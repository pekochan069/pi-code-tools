import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debugEval, debugRun, debugSessionForTests, debugStack, debugStop, resetDebuggerForTests, _debuggerInternals } from "./src/debugger";

async function assertRejects(fn: () => Promise<unknown>, includes: string) {
  try {
    await fn();
    throw new Error(`expected rejection including ${includes}`);
  } catch (err: any) {
    if (!String(err?.message ?? err).includes(includes)) throw err;
  }
}

async function cleanup(cwd: string) {
  try { await debugStop(cwd); } catch { /* best effort */ }
  resetDebuggerForTests();
}

function assertStoppedStack(result: any, targetName: string) {
  if (result.details.status !== "stopped") throw new Error(`expected stopped stack, got ${result.details.status}: ${result.text}`);
  if (!Array.isArray(result.details.frames) || result.details.frames.length === 0) throw new Error(`expected frames: ${result.text}`);
  if (!result.details.frames.some((frame: any) => String(frame.file ?? "").includes(targetName))) {
    throw new Error(`expected frame for ${targetName}: ${JSON.stringify(result.details.frames)}`);
  }
}

const dir = await mkdtemp(join(tmpdir(), "pi-code-tools-debugger-"));
const outsideDir = await mkdtemp(join(tmpdir(), "pi-code-tools-debugger-outside-"));
const homeDir = await mkdtemp(join(tmpdir(), "pi-code-tools-debugger-home-"));
const originalHome = process.env.HOME;
process.env.HOME = homeDir;
await mkdir(join(homeDir, ".pi/agent"), { recursive: true });

const jsFile = join(dir, "debug-target.js");
await writeFile(jsFile, "const answer = 41 + 1;\nsetTimeout(() => {}, 10000);\n", "utf8");
const tsFile = join(dir, "debug-target.ts");
await writeFile(tsFile, "const answer: number = 42;\nsetTimeout(() => {}, 10000);\n", "utf8");
const pyFile = join(dir, "debug_target.py");
await writeFile(pyFile, "answer = 42\nimport time\ntime.sleep(10)\n", "utf8");

await assertRejects(() => debugRun(dir, { path: "https://example.com/app.js" }), "Remote/URL");
await assertRejects(() => debugRun(dir, { path: "pid:1234" }), "Attach");
await assertRejects(() => debugRun(dir, { path: "debug-target.js", runtime: "deno" }), "Deno");
await assertRejects(() => debugRun(dir, { path: "debug-target.js", args: "--bad" as any }), "args must be an array");
await assertRejects(() => debugRun(dir, { path: "debug-target.js", host: "127.0.0.1" } as any), "unsupported parameter");

await writeFile(join(outsideDir, "secret.js"), "console.log('secret')\n", "utf8");
await mkdir(join(dir, "links"));
await symlink(join(outsideDir, "secret.js"), join(dir, "links", "secret.js"));
await assertRejects(() => debugRun(dir, { path: "links/secret.js", runtime: "node" }), "outside workspace");

const noSessionStop = await debugStop(dir);
if (!noSessionStop.text.includes("No active")) throw new Error("debug_stop should be no-op without a session");

if (await _debuggerInternals.commandExists("node")) {
  const [first, second] = await Promise.allSettled([
    debugRun(dir, { path: "debug-target.js", runtime: "node", timeout: 10 }),
    debugRun(dir, { path: "debug-target.js", runtime: "node", timeout: 10 }),
  ]);
  const fulfilled = [first, second].filter((r) => r.status === "fulfilled").length;
  const rejected = [first, second].filter((r) => r.status === "rejected").length;
  if (fulfilled !== 1 || rejected !== 1) throw new Error(`concurrent debug_run expected one success/one reject, got ${fulfilled}/${rejected}`);
  const stack = await debugStack(dir);
  assertStoppedStack(stack, "debug-target.js");
  const refused = await debugEval(dir, { expression: "1 + 1", allowEval: false });
  if (!refused.text.includes("refused")) throw new Error("debug_eval without allowEval should be refused");
  const disabled = await debugEval(dir, { expression: "1 + 1", allowEval: true });
  if (!disabled.text.includes("disabled")) throw new Error("debug_eval should require user config enablement");
  await writeFile(join(homeDir, ".pi/agent/debugger.json"), JSON.stringify({ enableEval: true, trusted: false }), "utf8");
  const untrusted = await debugEval(dir, { expression: "1 + 1", allowEval: true });
  if (!untrusted.text.includes("disabled")) throw new Error("debug_eval should ignore untrusted config");
  await writeFile(join(homeDir, ".pi/agent/debugger.json"), JSON.stringify({ enableEval: true }), "utf8");
  const evaluated = await debugEval(dir, { expression: "1 + 1", allowEval: true });
  if (!evaluated.text.includes("2")) throw new Error(`unexpected eval result: ${evaluated.text}`);
  await assertRejects(() => debugEval(dir, { expression: "(() => { throw new Error('boom') })()", allowEval: true }), "expression error");
  const longEval = await debugEval(dir, { expression: "'x'.repeat(5000)", allowEval: true });
  if (longEval.details.eval?.truncated !== true) throw new Error("expected long eval truncation");
  await cleanup(dir);
} else {
  console.log("skipping Node debugger smoke: node not found");
}

if (await _debuggerInternals.commandExists("bun")) {
  try {
    const run = await debugRun(dir, { path: "debug-target.ts", runtime: "bun", timeout: 10 });
    if (!run.details.runtime || run.details.runtime !== "bun") throw new Error("expected Bun runtime");
    const stack = await debugStack(dir);
    assertStoppedStack(stack, "debug-target.ts");
  } finally {
    await cleanup(dir);
  }
} else {
  console.log("skipping Bun debugger smoke: bun not found");
}

const python = await _debuggerInternals.commandExists("python3") ? "python3" : await _debuggerInternals.commandExists("python") ? "python" : undefined;
if (python) {
  const hasDebugpy = await new Promise<boolean>((resolve) => {
    const proc = Bun.spawn([python, "-c", "import debugpy"], { stdout: "ignore", stderr: "ignore" });
    proc.exited.then((code) => resolve(code === 0)).catch(() => resolve(false));
  });
  if (hasDebugpy) {
    try {
      const run = await debugRun(dir, { path: "debug_target.py", runtime: "python", timeout: 10 });
      if (run.details.runtime !== "python") throw new Error("expected Python runtime");
      const stack = await debugStack(dir);
      assertStoppedStack(stack, "debug_target.py");
    } finally {
      await cleanup(dir);
    }
  } else {
    console.log(`skipping Python debugger smoke: debugpy not available for ${python}`);
  }
} else {
  console.log("skipping Python debugger smoke: python not found");
}

process.env.HOME = originalHome;
console.log("debugger tests passed");
