import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { testCount } from "./affected.mjs";

export function describe(plan, commands, { base, ci, full, hook, owners, limits, label, shortcut }) {
  const selected = new Map();
  const add = (path, why) => selected.set(path, why);
  const reason = full ? "Full verification" : ci ? "CI baseline" : plan.fallback.join("; ");
  for (const owner of owners) {
    if (plan.verifierTests && owner.startsWith("scripts/") && (!plan.verifierFiles || plan.verifierFiles.includes(owner))) add(owner, reason || "Verifier inputs");
    if (owner.startsWith("crates/") && plan.rustIntegrationTargets.includes(owner.split("/").pop().slice(0, -3))) {
      add(owner, reason || "Core contract");
    }
  }
  if (full || plan.rustCoreLib) add("talaris-core:lib", reason || "Core implementation or integration");
  if ((full && process.platform === "win32") || plan.rustDesktopBins) add("talaris-desktop:bins", reason || "Native or core contract");
  for (const file of plan.desktopTests) add(`apps/desktop/${file}`, plan.reasons[file] || reason || "Desktop dependency or shared file input");
  if (plan.siteAppSourceTest) add("apps/site/tests/app-source.test.ts", reason || "Application labels");
  if (plan.claims) add("apps/site/tests/claims.test.ts", reason || "Website content or implementation evidence");
  if (plan.siteServers) add("apps/site/tests/site-servers.test.ts", "Website server isolation");
  for (const file of plan.siteSpecs) add(`apps/site/${file}`, reason || "Website or shared content");
  if (!plan.siteSpecs.length) {
    if (plan.siteLabelBrowser) add(`apps/site/tests/pages.spec.ts#${label}`, "Application labels");
    if (plan.siteShortcutBrowser) add(`apps/site/tests/pages.spec.ts#${shortcut}`, "Application shortcuts");
  }
  const skipped = owners.filter(path => !selected.has(path) && ![...selected.keys()].some(id => id.startsWith(`${path}#`)));
  return { base, mode: plan.mode, platform: process.platform, changed: plan.changed, fallback: plan.fallback,
    protections: ["existing tests", "source length", "inline Rust", "app patterns", "public metadata", "test inventory"],
    selected: [...selected.keys()].sort().map(id => ({ id, reason: selected.get(id) })),
    skipped: skipped.map(id => ({ id, reason: hook ? "Deferred to finish or CI" : "Outside selected inputs, mode or platform" })),
    platformSkips: plan.skippedPlatforms, left: plan.left, limits, commands };
}

export function execute(root, report, { hook, json, preview }) {
  const result = { status: preview ? "preview" : "running", passed: 0, completed: 0 };
  // WHY: The fast command prints one line on a pass and only the failing command's output.
  const brief = Boolean(report.left) && !preview && !json;
  const print = (!hook || preview) && !json && !brief;
  if (print) {
    console.log(`${result.status}: ${report.mode} on ${report.platform} from ${report.base}; limits: ${JSON.stringify(report.limits)}`);
    console.log(`Inputs: ${report.changed.join(", ") || "none"}; protections: ${report.protections.join(", ")}`);
    for (const reason of report.fallback) console.log(`Widening: ${reason}`);
    for (const note of report.platformSkips) console.log(note);
    for (const { id, reason } of report.selected) console.log(`Selected ${id}: ${reason}`);
    for (const { id, reason } of report.skipped) console.log(`Skipped ${id}: ${reason}`);
  }
  for (const { command, args, dir } of report.commands) {
    const label = `${dir}> ${command} ${args.join(" ")}`;
    if (print) console.log(label);
    if (preview) continue;
    try {
      const output = execFileSync(command === "node" ? process.execPath : command, args, {
        cwd: join(root, dir), stdio: "pipe", encoding: "utf8", maxBuffer: 32 << 20,
        env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" },
      });
      if (print && output) process.stdout.write(output);
      result.passed += testCount(args, output, report.selected.filter(test => test.id.startsWith("crates/core/tests/")).length);
      result.completed++;
    } catch (error) {
      const detail = [error.stdout, error.stderr].filter(Boolean).join("\n") || error.message;
      const failure = `${label} failed\n${hook ? detail.slice(-6000) : detail}`;
      throw Object.assign(new Error(failure), { report, result });
    }
  }
  if (!preview) result.status = "passed";
  if (json) console.log(JSON.stringify({ plan: report, result }));
  else if (print && !preview) console.log(`Passed: ${result.passed} tests, ${result.completed} commands`);
  else if (brief) console.log(`Passed: ${result.passed} tests, ${result.completed} commands. Left to CI: ${report.left.join(", ") || "nothing"}.`);
}
