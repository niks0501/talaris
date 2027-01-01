// Intent: the app audit requires regression checks on both pending and staged production code.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { changes, guardApp } from "./check.mjs";

const api = "apps/desktop/src/api.ts";
const main = "apps/desktop/src-tauri/src/main.rs";
const core = "crates/core/src/storage.rs";
function checkout(t, files) {
  const cwd = mkdtempSync(join(tmpdir(), "Talaris app guard "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
  const write = (path, source) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), source);
  };
  git("init", "-q");
  for (const [file, source] of Object.entries(files)) write(file, source);
  git("add", ".");
  const base = git("write-tree");
  return { cwd, write, git, check: () => guardApp(cwd, base, changes(cwd, base)) };
}

test("an existing empty catch cannot excuse a second one hidden in the index", t => {
  const old = "api.stopPlayback().catch(() => {});\n";
  const { write, git, check } = checkout(t, { [api]: old });
  write(api, old + old);
  git("add", api);
  write(api, old + "api.hidePanel().catch(plainError);");
  assert.throws(check, /staged.*Empty promise catch/);
  git("add", api);
  write("apps/desktop/src/best-effort.ts", "function bestEffort(promise: Promise<void>, reason: string) { return promise.catch(() => {}); }");
  check();
});

test("production discards need reasons, unlike tests and consumed options", t => {
  const { write, check } = checkout(t, {});
  const source = "fn close() {\nlet _ = stream.flush();\nfs::remove_file(path).ok();\n}";
  write(core, source);
  assert.throws(check, /storage\.rs:2: Ignored call.*\n.*storage\.rs:3: Ignored call/);
  write(core, `#[cfg(test)] mod tests { ${source} }
fn close() {
    // reason: the file may have been removed already
    fs::remove_file(path).ok();
    let count = read_count().ok();
}`);
  check();
});

test("main-thread command names can retire but cannot be exchanged", t => {
  const old = "#[tauri::command] fn get_snapshot() {}";
  const { write, check } = checkout(t, { [main]: old });
  write(main, old.replace("get_snapshot", "save_settings"));
  assert.throws(check, /Main-thread Tauri command/);
  write(main, `${old}\n#[tauri::command] async fn save_settings() {}\n#[tauri::command(async)] fn play_from() {}`);
  check();
});

test("removing a registration rejects an unchanged invoke even when the Rust function remains", t => {
  const source = "fn main() { app.invoke_handler(tauri::generate_handler![commands::get_snapshot, commands::play_from]); }";
  const { write, check } = checkout(t, { [main]: source, [api]: 'invoke<void>("play_from", { jobId });' });
  write(main, source.replace(", commands::play_from", "") + "\nfn play_from() {}");
  assert.throws(check, /Unregistered Tauri invoke: play_from/);
  write(main, source + "\n");
  check();
});

for (const [path, header, statement] of [[core, "fn save()", "writer.flush()?;"], [api, "const save = async () =>", "await saveSettings();"]]) {
  test(`${path} rejects new and growing long functions but permits shrinking`, t => {
    const body = lines => `${header} {\n${`  ${statement}\n`.repeat(lines - 2)}}`;
    const { write, check } = checkout(t, { [path]: body(152) });
    write(path, body(151));
    check();
    write(path, body(153));
    assert.throws(check, /153 lines/);
    write(path, body(151).replace("save(", "commit(").replace("save =", "commit ="));
    assert.throws(check, /151 lines/);
  });
}

test("typed lint rejects an unhandled asynchronous save", t => {
  const desktop = resolve(import.meta.dirname, "../apps/desktop");
  const { cwd } = checkout(t, { "tsconfig.json": '{"compilerOptions":{"target":"ES2022"}}',
    "save.ts": "declare function saveSettings(): Promise<void>;\nsaveSettings();" });
  // WHY: Oxlint resolves its type-aware executable from the linted project, not the CLI path.
  symlinkSync(join(desktop, "node_modules"), join(cwd, "node_modules"), "junction");
  const result = spawnSync(process.execPath, [join(desktop, "node_modules/oxlint/bin/oxlint"), "--config",
    join(desktop, "oxlint-promises.json"), "--type-aware", "--threads=1", "save.ts"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout + result.stderr, /no-floating-promises/);
});

// Intent: a caught value's own text cannot be put on a page.
for (const [form, source] of [
  ["catch clause", "try { save(); } catch (e) { show(String(e)); }"],
  ["promise catch", "save().catch(e => show(e.message));"],
  ["second then argument", "save().then(done, e => show(`${e}`));"],
  ["handler passed by name", "function failed(error) { show(error); }\nsave().catch(failed);"],
  ["handler from elsewhere", "save().catch(show);"],
  ["destructured error", "try { save(); } catch ({ message }) { show(message); }"],
]) {
  test(`a ${form} may not pass on the caught value`, t => {
    const { write, check } = checkout(t, {});
    write("apps/desktop/src/panel.ts", source);
    assert.throws(check, /panel\.ts:\d+: A caught value may only reach plainError/);
  });
}

test("a caught value reaches plainError or is thrown again, and an old raw one still fails", t => {
  const raw = "try { save(); } catch (e) { show(String(e)); }\n";
  const { write, check } = checkout(t, { "apps/desktop/src/panel.ts": raw });
  write("apps/desktop/src/panel.ts", `${raw}// changed`);
  assert.throws(check, /caught value/);
  write("apps/desktop/src/panel.ts", `function failed(error) { show(plainError(error)); }
save().catch(failed);
save().catch(() => retry());
try { save(); } catch (e) { if (late) throw e; show(plainError(e)); }`);
  check();
});

// Intent: a command cannot send system text to a page.
test("a command fails with plain words or the Ask AI states", t => {
  const command = error => `#[tauri::command(async)] fn save() -> Result<(), ${error}> { Ok(()) }`;
  const { write, check } = checkout(t, {});
  for (const error of ["String", "talaris_core::Error"]) {
    write(main, command(error));
    assert.throws(check, /A command's error reaches a page.*save/);
  }
  write(main, "#[tauri::command(async)] fn save() -> talaris_core::Result<()> { Ok(()) }");
  assert.throws(check, /A command's error reaches a page/);
  for (const error of ["Plain", "AskError"]) {
    write(main, command(error));
    check();
  }
});

test("a serialised field of words cannot be plain text from anywhere", t => {
  const { write, check } = checkout(t, {});
  write(core, "#[derive(Serialize)] pub struct Row { pub error: Option<String> }");
  assert.throws(check, /A page shows this field as words.*Row\.error/);
  write(core, "#[derive(serde::Serialize)] pub enum Said { Failed { save_message: &'static str } }");
  assert.throws(check, /Said::Failed\.save_message/);
  write(core, `#[derive(Serialize)] pub struct Row { pub error: Option<Plain>, pub skipped_reason: String,
    #[serde(skip)] pub message: String }
#[derive(Deserialize)] pub struct Read { pub error: String }`);
  check();
});
