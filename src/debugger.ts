import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveWorkspaceFile } from "./hashline";

export type DebugRuntime = "auto" | "python" | "bun" | "node" | "deno";
export type DebugLaunchMode = "stopOnEntry" | "runUntilException";
export type DebugStatus = "starting" | "stopped" | "running" | "exited";

export type DebugRunParams = {
  path?: string;
  args?: string[];
  runtime?: DebugRuntime;
  mode?: DebugLaunchMode;
  timeout?: number;
};

export type DebugStackParams = { timeout?: number };
export type DebugEvalParams = { expression?: string; allowEval?: boolean; timeout?: number };
export type DebugStopParams = { timeout?: number };

export type DebugFrame = {
  id?: number | string;
  index: number;
  name: string;
  file?: string;
  line?: number;
  column?: number;
};

export type DebugToolResult = {
  text: string;
  details: Record<string, any>;
};

type RuntimeKind = "python" | "bun" | "node";
type RuntimeProc = ChildProcessWithoutNullStreams;
type Pending<T = any> = { resolve: (value: T) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };
type Waiter<T = any> = { resolve: (value: T) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

type DebugSession = {
  id: string;
  cwd: string;
  target: string;
  displayTarget: string;
  runtime: RuntimeKind;
  mode: DebugLaunchMode;
  status: DebugStatus;
  stopReason?: string;
  exitCode?: number | null;
  frames: DebugFrame[];
  threadId?: number;
  process?: RuntimeProc;
  helper?: RuntimeProc;
  dap?: DapClient;
  inspector?: InspectorClient;
  scripts?: Map<string, string>;
  output: OutputBuffer;
  startedAt: number;
};

const DEFAULT_TIMEOUT_SECONDS = 8;
const STARTUP_TIMEOUT_SECONDS = 10;
const STOP_TIMEOUT_SECONDS = 3;
const MAX_FRAMES = 20;
const OUTPUT_LIMIT = 12_000;
const EVAL_LIMIT = 4_000;
const SECRET_KEY_RE = /(token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|auth|session)/i;

let activeSession: DebugSession | undefined;
let launchInProgress = false;

export async function debugRun(cwd: string, params: DebugRunParams, signal?: AbortSignal): Promise<DebugToolResult> {
  rejectUnknown(params, ["path", "args", "runtime", "mode", "timeout"], "debug_run");
  if (signal?.aborted) return { text: "Cancelled", details: { ok: false, cancelled: true } };
  if (activeSession || launchInProgress) throw new Error("A debug session is already active. Call debug_stop before debug_run.");

  launchInProgress = true;
  let session: DebugSession | undefined;
  let aborted = false;
  let abortPromise: Promise<void> | undefined;
  let abortHandler: (() => void) | undefined;
  try {
    const root = await fsp.realpath(cwd);
    const targetPath = requireTarget(params.path);
    rejectOutOfScopeTarget(targetPath, params.runtime);
    const target = await resolveWorkspaceFile(root, targetPath);
    const runtime = await resolveRuntime(target, params.runtime ?? "auto");
    const mode = params.mode ?? "stopOnEntry";
    if (!isLaunchMode(mode)) throw new Error(`Unsupported debug_run mode: ${String(params.mode)}`);
    const args = validateArgs(params.args ?? []);
    const timeout = timeoutSeconds(params.timeout, STARTUP_TIMEOUT_SECONDS);

    session = {
      id: randomBytes(8).toString("hex"),
      cwd: root,
      target,
      displayTarget: path.relative(root, target) || path.basename(target),
      runtime,
      mode,
      status: "starting",
      frames: [],
      output: new OutputBuffer(buildRedactors(process.env), OUTPUT_LIMIT),
      startedAt: Date.now(),
    };
    activeSession = session;
    abortHandler = () => {
      aborted = true;
      abortPromise = cleanupSession(session!, "abort", 1).finally(() => {
        if (activeSession === session) activeSession = undefined;
        launchInProgress = false;
      });
    };
    signal?.addEventListener("abort", abortHandler, { once: true });

    if (runtime === "python") await startPython(session, args, timeout);
    else await startInspectorRuntime(session, args, timeout);
    if (aborted || signal?.aborted) {
      await abortPromise;
      throw new Error("Cancelled");
    }

    launchInProgress = false;
    return result(`Started debug session ${session.id} (${session.runtime}) for ${session.displayTarget}.\n${formatStatus(session)}${nextStepHint(session)}`, session, { ok: true });
  } catch (err) {
    if (session) await cleanupSession(session, "failed-start", 1).catch(() => undefined);
    if (activeSession === session) activeSession = undefined;
    launchInProgress = false;
    throw err;
  } finally {
    if (abortHandler) signal?.removeEventListener("abort", abortHandler);
    if (!activeSession) launchInProgress = false;
  }
}

export async function debugStack(cwd: string, params: DebugStackParams = {}): Promise<DebugToolResult> {
  rejectUnknown(params, ["timeout"], "debug_stack");
  const session = await requireActiveSession(cwd);
  await refreshStack(session, timeoutSeconds(params.timeout, DEFAULT_TIMEOUT_SECONDS));
  const text = [`Debug stack (${session.runtime}) ${session.status}: ${session.displayTarget}`, formatFrames(session), tailOutput(session)].filter(Boolean).join("\n");
  return result(text, session, { ok: true });
}

export async function debugEval(cwd: string, params: DebugEvalParams): Promise<DebugToolResult> {
  rejectUnknown(params, ["expression", "allowEval", "timeout"], "debug_eval");
  const session = await requireActiveSession(cwd);
  const expression = params.expression;
  if (!expression || typeof expression !== "string") throw new Error("debug_eval requires expression.");
  if (params.allowEval !== true) return result("debug_eval refused: set allowEval: true for this call after confirming the expression is safe and scoped.", session, { ok: false, refused: true, reason: "allowEval required" });
  if (!(await evalEnabled())) return result("debug_eval refused: eval is disabled. Enable it only in trusted user/global Pi config, then retry with allowEval: true.", session, { ok: false, refused: true, reason: "eval disabled" });
  if (session.status !== "stopped" || session.frames.length === 0) return result(`debug_eval refused: session is ${session.status}; eval requires a stopped frame.`, session, { ok: false, refused: true, reason: "not stopped" });

  const timeout = timeoutSeconds(params.timeout, DEFAULT_TIMEOUT_SECONDS);
  const value = session.runtime === "python"
    ? await evalPython(session, expression, timeout)
    : await evalInspector(session, expression, timeout);
  return result(`debug_eval result (${session.runtime}):\n${value.text}`, session, { ok: true, eval: value.details });
}

export async function debugStop(cwd: string, params: DebugStopParams = {}): Promise<DebugToolResult> {
  rejectUnknown(params, ["timeout"], "debug_stop");
  if (!activeSession) return { text: "No active debug session.", details: { ok: true, status: "idle" } };
  const session = await requireActiveSession(cwd);
  await cleanupSession(session, "user-stop", timeoutSeconds(params.timeout, STOP_TIMEOUT_SECONDS));
  if (activeSession === session) activeSession = undefined;
  return result(`Stopped debug session ${session.id} (${session.runtime}) for ${session.displayTarget}.`, session, { ok: true, stopped: true });
}

export function debugSessionForTests() { return activeSession ? summarize(activeSession) : undefined; }
export function resetDebuggerForTests() { activeSession = undefined; launchInProgress = false; }

async function startPython(session: DebugSession, args: string[], timeout: number) {
  const python = await findPython();
  if (!python) throw new Error("Python not found. Install python3/python and debugpy, then retry.");
  const debugpy = await checkCommand(python, ["-c", "import debugpy"], 5);
  if (!debugpy) throw new Error(`debugpy not found for ${python}. Install with: ${python} -m pip install debugpy`);

  const proc = spawnManaged(python, ["-m", "debugpy.adapter"], session.cwd, session.output);
  session.helper = proc;
  session.process = proc;
  proc.on("exit", (code) => {
    if (activeSession === session && session.status !== "exited") {
      session.status = "exited";
      session.exitCode = code;
    }
  });

  const client = new DapClient(proc, session.output);
  session.dap = client;
  client.onEvent("stopped", (body) => {
    session.status = "stopped";
    session.stopReason = body?.reason ?? "stopped";
    session.threadId = body?.threadId;
  });
  client.onEvent("continued", () => { session.status = "running"; session.frames = []; });
  client.onEvent("terminated", () => { session.status = "exited"; session.frames = []; });
  client.onEvent("exited", (body) => { session.status = "exited"; session.exitCode = body?.exitCode; session.frames = []; });

  await client.request("initialize", { adapterID: "debugpy", pathFormat: "path", linesStartAt1: true, columnsStartAt1: true }, timeout);
  const initialized = client.waitEvent("initialized", timeout);
  const launchPromise = client.request("launch", {
    name: "Pi debug",
    type: "python",
    request: "launch",
    program: session.target,
    args,
    cwd: session.cwd,
    console: "internalConsole",
    stopOnEntry: session.mode === "stopOnEntry",
    justMyCode: false,
  }, timeout);
  await initialized;
  await client.request("setExceptionBreakpoints", { filters: ["uncaught"] }, timeout).catch(() => undefined);
  await client.request("configurationDone", {}, timeout);
  await launchPromise.catch((err) => { throw err; });
  await waitForStopOrExit(session, timeout);
  await refreshPythonStack(session, timeout).catch(() => undefined);
}

async function startInspectorRuntime(session: DebugSession, args: string[], timeout: number) {
  const command = session.runtime;
  if (!(await commandExists(command))) throw new Error(`${command} not found. Install ${command} or choose a different runtime.`);
  if (typeof (globalThis as any).WebSocket !== "function") throw new Error("WebSocket is unavailable in this Pi runtime. Add a tiny WebSocket dependency or run under Node 22+.");

  const flag = session.runtime === "bun" ? "--inspect-wait=127.0.0.1:0" : session.mode === "stopOnEntry" ? "--inspect-brk=127.0.0.1:0" : "--inspect-wait=127.0.0.1:0";
  const procArgs = [flag, session.target, ...args];
  const urlWatcher = createInspectorUrlWatcher(timeout);
  const proc = spawnManaged(command, procArgs, session.cwd, session.output, urlWatcher.onData);
  session.process = proc;
  proc.on("exit", (code) => {
    if (activeSession === session && session.status !== "exited") {
      session.status = "exited";
      session.exitCode = code;
      session.frames = [];
    }
  });

  proc.on("exit", () => urlWatcher.fail(new Error("Debuggee exited before inspector URL was available.")));
  const wsUrl = await urlWatcher.promise.finally(urlWatcher.stop);
  const inspector = await InspectorClient.connect(wsUrl, session.output, timeout);
  session.inspector = inspector;
  session.scripts = new Map();
  inspector.onEvent("Debugger.scriptParsed", (body) => {
    if (body?.scriptId && body?.url) session.scripts?.set(String(body.scriptId), String(body.url));
  });
  inspector.onEvent("Debugger.paused", (body) => {
    session.status = "stopped";
    session.stopReason = body?.reason ?? "paused";
    session.frames = formatInspectorFrames(session.cwd, body?.callFrames ?? [], session.scripts, session.displayTarget);
  });
  inspector.onEvent("Debugger.resumed", () => { session.status = "running"; session.frames = []; });
  inspector.onEvent("Runtime.consoleAPICalled", (body) => session.output.append("console", String(body?.args?.map((a: any) => a.value ?? a.description ?? "").join(" ") ?? "")));

  await inspector.request("Runtime.enable", {}, timeout).catch(() => undefined);
  await inspector.request("Debugger.enable", {}, timeout);
  if (session.runtime === "bun") {
    await inspector.request("Inspector.enable", {}, timeout).catch(() => undefined);
    await inspector.request("Debugger.setBreakpointsActive", { active: true }, timeout).catch(() => undefined);
    if (session.mode === "stopOnEntry") {
      await inspector.request("Debugger.setBreakpointByUrl", { lineNumber: 0, urlRegex: `${escapeRegExp(session.target)}$` }, timeout).catch(() => undefined);
    }
    await inspector.request("Debugger.setPauseOnExceptions", { state: "uncaught" }, timeout).catch(() => undefined);
    await inspector.request("Inspector.initialized", {}, timeout).catch(() => undefined);
  } else {
    await inspector.request("Debugger.setPauseOnExceptions", { state: "uncaught" }, timeout).catch(() => undefined);
    await inspector.request("Runtime.runIfWaitingForDebugger", {}, timeout).catch(() => undefined);
  }

  if (session.mode === "stopOnEntry") {
    await waitForStopOrExit(session, timeout).catch(() => { session.status = proc.exitCode === null ? "running" : "exited"; });
  } else {
    await waitForStopOrExit(session, Math.min(timeout, 2)).catch(() => { session.status = proc.exitCode === null ? "running" : "exited"; });
  }
}

async function refreshStack(session: DebugSession, timeout: number) {
  if (session.status === "exited") return;
  if (session.runtime === "python") await refreshPythonStack(session, timeout);
  if (session.runtime !== "python" && session.status === "stopped" && session.frames.length === 0) {
    // Inspector stacks arrive on Debugger.paused. If none are cached, report current state honestly.
    session.stopReason ??= "stopped";
  }
}

async function refreshPythonStack(session: DebugSession, timeout: number) {
  if (!session.dap || session.status !== "stopped") return;
  let threadId = session.threadId;
  if (!threadId) {
    const threads = await session.dap.request("threads", {}, timeout);
    threadId = threads?.threads?.[0]?.id;
    session.threadId = threadId;
  }
  if (!threadId) return;
  const stack = await session.dap.request("stackTrace", { threadId, levels: MAX_FRAMES }, timeout);
  session.frames = (stack?.stackFrames ?? []).slice(0, MAX_FRAMES).map((frame: any, index: number) => ({
    id: frame.id,
    index,
    name: frame.name ?? "<unknown>",
    file: frame.source?.path ? displayPath(session.cwd, frame.source.path) : frame.source?.name,
    line: frame.line,
    column: frame.column,
  }));
}

async function evalPython(session: DebugSession, expression: string, timeout: number) {
  const frame = session.frames[0];
  if (!session.dap || typeof frame?.id !== "number") throw new Error("No active Python frame for eval.");
  const body = await session.dap.request("evaluate", { expression, frameId: frame.id, context: "watch" }, timeout);
  const raw = String(body?.result ?? "");
  const text = truncate(raw, EVAL_LIMIT);
  return { text, details: { result: text, truncated: raw.length > text.length } };
}

async function evalInspector(session: DebugSession, expression: string, timeout: number) {
  const frame = session.frames[0];
  if (!session.inspector || typeof frame?.id !== "string") throw new Error("No active JS/TS frame for eval.");
  const params = { callFrameId: frame.id, expression, objectGroup: session.id, returnByValue: true, silent: true, timeout: Math.max(1, timeout) * 1000 };
  let body: any;
  try {
    body = await session.inspector.request("Debugger.evaluateOnCallFrame", params, timeout);
  } catch {
    body = await session.inspector.request("Debugger.evaluateOnCallFrame", { callFrameId: frame.id, expression, objectGroup: session.id, returnByValue: true }, timeout);
  }
  await session.inspector.request("Runtime.releaseObjectGroup", { objectGroup: session.id }, 1).catch(() => undefined);
  if (body?.exceptionDetails || body?.wasThrown) {
    const message = body?.exceptionDetails?.text ?? body?.result?.description ?? "expression threw";
    throw new Error(`debug_eval expression error: ${message}`);
  }
  const rawValue = body?.result?.value ?? body?.result?.description ?? body?.result?.type ?? "undefined";
  const raw = typeof rawValue === "string" ? rawValue : JSON.stringify(rawValue);
  const text = truncate(raw, EVAL_LIMIT);
  return { text, details: { result: text, truncated: raw.length > text.length } };
}

async function cleanupSession(session: DebugSession, reason: string, timeout: number) {
  session.status = session.status === "exited" ? "exited" : "running";
  if (session.dap) {
    await session.dap.request("terminate", {}, Math.min(timeout, 2)).catch(() => undefined);
    await session.dap.request("disconnect", { terminateDebuggee: true }, Math.min(timeout, 2)).catch(() => undefined);
  }
  if (session.inspector) session.inspector.close();
  const procs = [session.process, session.helper].filter(Boolean) as RuntimeProc[];
  for (const proc of [...new Set(procs)]) await terminateProcess(proc, timeout);
  session.status = "exited";
  session.stopReason = reason;
  session.frames = [];
}

async function requireActiveSession(cwd: string): Promise<DebugSession> {
  if (!activeSession) throw new Error("No active debug session. Call debug_run first.");
  const root = await fsp.realpath(cwd);
  if (root !== activeSession.cwd) throw new Error(`Active debug session belongs to another workspace: ${activeSession.cwd}`);
  return activeSession;
}

function requireTarget(input: unknown) {
  if (typeof input !== "string" || input.trim() === "") throw new Error("debug_run requires path.");
  return input.trim();
}

function rejectOutOfScopeTarget(input: string, runtime?: DebugRuntime) {
  if (runtime === "deno") throw new Error("Deno debugging is out of scope for this MVP.");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) throw new Error("Remote/URL debug targets are not allowed.");
  if (/^(pid|attach|port|host|ws|chrome|browser)[:=]/i.test(input)) throw new Error("Attach, remote port, and browser debugging are out of scope for this MVP.");
}

async function resolveRuntime(target: string, requested: DebugRuntime): Promise<RuntimeKind> {
  const ext = path.extname(target).toLowerCase();
  if (requested === "deno") throw new Error("Deno debugging is out of scope for this MVP.");
  if (requested === "python" || requested === "bun" || requested === "node") return requested;
  if (ext === ".py") return "python";
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) {
    if (await commandExists("bun")) return "bun";
    if (await commandExists("node")) return "node";
    throw new Error("No JS/TS runtime found. Install bun or node.");
  }
  throw new Error(`Unsupported debug target type: ${ext || "extensionless"}. Supported: .py, .js, .mjs, .cjs, .ts, .tsx, .jsx`);
}

function isLaunchMode(value: string): value is DebugLaunchMode {
  return value === "stopOnEntry" || value === "runUntilException";
}

function validateArgs(args: unknown): string[] {
  if (!Array.isArray(args)) throw new Error("debug_run args must be an array of strings.");
  return args.map((arg) => {
    if (typeof arg !== "string") throw new Error("debug_run args must be an array of strings.");
    return arg;
  });
}

function rejectUnknown(params: Record<string, any> | undefined, allowed: string[], tool: string) {
  if (!params || typeof params !== "object") return;
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(params).filter((key) => !allowedSet.has(key));
  if (unknown.length) throw new Error(`${tool} unsupported parameter(s): ${unknown.join(", ")}`);
}

async function evalEnabled() {
  const home = process.env.HOME;
  if (!home) return false;
  const file = path.join(home, ".pi/agent/debugger.json");
  try {
    const parsed = JSON.parse(await fsp.readFile(file, "utf8"));
    if (parsed?.trusted === false) return false;
    return parsed?.enableEval === true || parsed?.evalEnabled === true;
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    return false;
  }
}

function spawnManaged(command: string, args: string[], cwd: string, output: OutputBuffer, onRaw?: (text: string) => void): RuntimeProc {
  const proc = spawn(command, args, {
    cwd,
    env: sanitizedEnv(process.env),
    stdio: "pipe",
    detached: process.platform !== "win32",
  });
  proc.stdout.on("data", (chunk) => { const text = chunk.toString("utf8"); onRaw?.(text); output.append("stdout", text); });
  proc.stderr.on("data", (chunk) => { const text = chunk.toString("utf8"); onRaw?.(text); output.append("stderr", text); });
  proc.on("error", (err) => output.append("error", err.message));
  return proc;
}

function sanitizedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keep = new Set(["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TMP", "TEMP", "VIRTUAL_ENV", "CONDA_PREFIX", "PYENV_VERSION"]);
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (keep.has(key) || key.startsWith("LC_")) next[key] = value;
  }
  return next;
}

function buildRedactors(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env)
    .filter(([key, value]) => value && value.length > 3 && SECRET_KEY_RE.test(key))
    .map(([, value]) => value!)
    .slice(0, 50);
}

class OutputBuffer {
  private chunks: string[] = [];
  constructor(private redactors: string[], private limit: number) {}
  append(kind: string, raw: string) {
    if (!raw) return;
    let text = raw;
    for (const secret of this.redactors) text = text.split(secret).join("[redacted]");
    text = text.replace(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/g, "ws://127.0.0.1:[redacted]");
    this.chunks.push(`[${kind}] ${text}`);
    let joined = this.chunks.join("");
    if (joined.length > this.limit) {
      joined = joined.slice(joined.length - this.limit);
      this.chunks = [joined];
    }
  }
  tail(max = 2000) { return truncate(this.chunks.join(""), max).trim(); }
}

class DapClient {
  private seq = 1;
  private buffer = Buffer.alloc(0);
  private pending = new Map<number, Pending>();
  private waiters = new Map<string, Waiter[]>();
  private listeners = new Map<string, Array<(body: any) => void>>();

  constructor(private proc: RuntimeProc, private output: OutputBuffer) {
    proc.stdout.on("data", (chunk) => this.onData(chunk));
  }

  onEvent(event: string, fn: (body: any) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  request(command: string, args: any, timeout: number): Promise<any> {
    const seq = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`DAP timeout: ${command}`));
      }, Math.max(1, timeout) * 1000);
      this.pending.set(seq, { resolve, reject, timer });
      try {
        this.send({ seq, type: "request", command, arguments: args });
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(seq);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  waitEvent(event: string, timeout: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.waiters.get(event) ?? [];
        this.waiters.set(event, list.filter((w) => w.timer !== timer));
        reject(new Error(`DAP timeout waiting for ${event}`));
      }, Math.max(1, timeout) * 1000);
      const list = this.waiters.get(event) ?? [];
      list.push({ resolve, reject, timer });
      this.waiters.set(event, list);
    });
  }

  private onData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.buffer.slice(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) return;
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.slice(start, start + length).toString("utf8");
      this.buffer = this.buffer.slice(start + length);
      this.handle(JSON.parse(body));
    }
  }

  private handle(msg: any) {
    if (msg.type === "response") {
      const pending = this.pending.get(msg.request_seq);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.request_seq);
      if (msg.success === false) pending.reject(new Error(msg.message ?? msg.body?.error?.format ?? JSON.stringify(msg.body ?? msg)));
      else pending.resolve(msg.body ?? {});
      return;
    }
    if (msg.type === "event") {
      if (msg.event === "output") this.output.append(msg.body?.category ?? "output", msg.body?.output ?? "");
      for (const fn of this.listeners.get(msg.event) ?? []) fn(msg.body ?? {});
      const waiters = this.waiters.get(msg.event) ?? [];
      this.waiters.delete(msg.event);
      for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.resolve(msg.body ?? {}); }
      return;
    }
    if (msg.type === "request") {
      this.send({ seq: this.seq++, type: "response", request_seq: msg.seq, success: true, command: msg.command });
    }
  }

  private send(msg: any) {
    const body = JSON.stringify(msg);
    this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  }
}

class InspectorClient {
  private seq = 1;
  private pending = new Map<number, Pending>();
  private waiters = new Map<string, Waiter[]>();
  private listeners = new Map<string, Array<(body: any) => void>>();

  static async connect(url: string, output: OutputBuffer, timeout: number): Promise<InspectorClient> {
    const WS = (globalThis as any).WebSocket;
    const socket = new WS(url);
    const client = new InspectorClient(socket, output);
    await client.open(timeout);
    return client;
  }

  private constructor(private socket: any, private output: OutputBuffer) {
    socket.addEventListener("message", (event: any) => this.handle(JSON.parse(String(event.data))));
    socket.addEventListener("error", () => this.output.append("inspector", "WebSocket error\n"));
  }

  onEvent(event: string, fn: (body: any) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  request(method: string, params: any, timeout: number): Promise<any> {
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Inspector timeout: ${method}`));
      }, Math.max(1, timeout) * 1000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (err: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  waitEvent(method: string, timeout: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = this.waiters.get(method) ?? [];
        this.waiters.set(method, list.filter((w) => w.timer !== timer));
        reject(new Error(`Inspector timeout waiting for ${method}`));
      }, Math.max(1, timeout) * 1000);
      const list = this.waiters.get(method) ?? [];
      list.push({ resolve, reject, timer });
      this.waiters.set(method, list);
    });
  }

  close() { try { this.socket.close(); } catch { /* best effort */ } }

  private open(timeout: number): Promise<void> {
    if (this.socket.readyState === 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Inspector WebSocket open timeout")), Math.max(1, timeout) * 1000);
      this.socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      this.socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Inspector WebSocket failed")); }, { once: true });
    });
  }

  private handle(msg: any) {
    if (typeof msg.id === "number") {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else pending.resolve(msg.result ?? {});
      return;
    }
    if (typeof msg.method === "string") {
      for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params ?? {});
      const waiters = this.waiters.get(msg.method) ?? [];
      this.waiters.delete(msg.method);
      for (const waiter of waiters) { clearTimeout(waiter.timer); waiter.resolve(msg.params ?? {}); }
    }
  }
}

async function waitForStopOrExit(session: DebugSession, timeout: number) {
  const deadline = Date.now() + Math.max(1, timeout) * 1000;
  while (Date.now() < deadline) {
    if (session.status === "stopped" || session.status === "exited") return;
    if (session.process?.exitCode !== null && session.process?.exitCode !== undefined) { session.status = "exited"; return; }
    await sleep(50);
  }
  throw new Error("Debugger did not stop before timeout.");
}

function createInspectorUrlWatcher(timeout: number) {
  let text = "";
  let settled = false;
  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (err: Error) => void;
  const timer = setTimeout(() => fail(new Error("Timed out waiting for inspector WebSocket URL.")), Math.max(1, timeout) * 1000);
  const promise = new Promise<string>((resolve, reject) => { resolveUrl = resolve; rejectUrl = reject; });
  const onData = (chunk: string) => {
    if (settled) return;
    text += chunk;
    const match = /ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/.exec(text);
    if (match) {
      settled = true;
      clearTimeout(timer);
      resolveUrl(match[0]);
    }
  };
  function fail(err: Error) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    rejectUrl(err);
  }
  const stop = () => clearTimeout(timer);
  return { promise, onData, fail, stop };
}

function formatInspectorFrames(cwd: string, callFrames: any[], scripts?: Map<string, string>, fallbackTarget?: string): DebugFrame[] {
  return callFrames.slice(0, MAX_FRAMES).map((frame, index) => {
    const scriptId = frame.location?.scriptId ? String(frame.location.scriptId) : undefined;
    const url = frame.url ?? frame.location?.url ?? (scriptId ? scripts?.get(scriptId) : undefined);
    return {
      id: frame.callFrameId,
      index,
      name: frame.functionName || "<anonymous>",
      file: displayUrl(cwd, url) ?? (index === 0 ? fallbackTarget : undefined),
      line: typeof frame.location?.lineNumber === "number" ? frame.location.lineNumber + 1 : undefined,
      column: typeof frame.location?.columnNumber === "number" ? frame.location.columnNumber + 1 : undefined,
    };
  });
}

function formatStatus(session: DebugSession) {
  const bits = [`status=${session.status}`, `runtime=${session.runtime}`, `mode=${session.mode}`];
  if (session.stopReason) bits.push(`reason=${session.stopReason}`);
  if (session.exitCode !== undefined) bits.push(`exitCode=${session.exitCode}`);
  return bits.join(" ");
}

function formatFrames(session: DebugSession) {
  if (session.status === "running") return "Program is running; no stopped stack is available.";
  if (session.status === "exited") return `Program exited${session.exitCode !== undefined ? ` with code ${session.exitCode}` : ""}.`;
  if (!session.frames.length) return "No stack frames available.";
  return session.frames.map((frame) => `${frame.index}: ${frame.name} (${frame.file ?? "unknown"}${frame.line ? `:${frame.line}` : ""})`).join("\n");
}

function nextStepHint(session: DebugSession) {
  if (session.status === "stopped") return "\nNext: use debug_stack to inspect, debug_eval only if explicitly needed, then debug_stop.";
  if (session.status === "running") return "\nNext: use debug_stack for status or debug_stop to clean up.";
  return "\nNext: use debug_stop to clear session state.";
}

function tailOutput(session: DebugSession) {
  const tail = session.output.tail(1200);
  return tail ? `Recent output:\n${tail}` : "";
}

function result(text: string, session: DebugSession, extra: Record<string, any>): DebugToolResult {
  return { text, details: { ...extra, ...summarize(session) } };
}

function summarize(session: DebugSession) {
  return {
    sessionId: session.id,
    status: session.status,
    runtime: session.runtime,
    mode: session.mode,
    target: session.displayTarget,
    stopReason: session.stopReason,
    exitCode: session.exitCode,
    frames: session.frames,
  };
}

function displayPath(cwd: string, file: string) {
  return path.isAbsolute(file) ? path.relative(cwd, file) || path.basename(file) : file;
}

function displayUrl(cwd: string, url: string | undefined) {
  if (!url) return undefined;
  try {
    if (url.startsWith("file://")) return displayPath(cwd, fileURLToPath(url));
  } catch { /* ignore */ }
  return url || undefined;
}

async function findPython() {
  if (await commandExists("python3")) return "python3";
  if (await commandExists("python")) return "python";
  return undefined;
}

async function commandExists(cmd: string): Promise<boolean> {
  if (cmd.includes(path.sep)) return fs.existsSync(cmd);
  return (process.env.PATH ?? "").split(path.delimiter).some((p) => fs.existsSync(path.join(p, cmd)));
}

function syncCommandExists(cmd: string): boolean {
  if (cmd.includes(path.sep)) return fs.existsSync(cmd);
  return (process.env.PATH ?? "").split(path.delimiter).some((p) => fs.existsSync(path.join(p, cmd)));
}

async function checkCommand(command: string, args: string[], timeout: number) {
  return new Promise<boolean>((resolve) => {
    const proc = spawn(command, args, { stdio: "ignore", env: sanitizedEnv(process.env) });
    const timer = setTimeout(() => { proc.kill(); resolve(false); }, Math.max(1, timeout) * 1000);
    proc.on("exit", (code) => { clearTimeout(timer); resolve(code === 0); });
    proc.on("error", () => { clearTimeout(timer); resolve(false); });
  });
}

async function terminateProcess(proc: RuntimeProc, timeout: number) {
  if (proc.exitCode !== null || proc.killed) return;
  const pid = proc.pid;
  if (!pid) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, "SIGTERM");
    else proc.kill("SIGTERM");
  } catch {
    try { proc.kill("SIGTERM"); } catch { /* best effort */ }
  }
  const exited = await waitForExit(proc, timeout).catch(() => false);
  if (exited) return;
  try {
    if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
    else proc.kill("SIGKILL");
  } catch {
    try { proc.kill("SIGKILL"); } catch { /* best effort */ }
  }
  await waitForExit(proc, 1).catch(() => undefined);
}

function waitForExit(proc: RuntimeProc, timeout: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.killed) return Promise.resolve(true);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error("process exit timeout")); }, Math.max(1, timeout) * 1000);
    const onExit = () => { cleanup(); resolve(true); };
    const cleanup = () => { clearTimeout(timer); proc.off("exit", onExit); };
    proc.on("exit", onExit);
  });
}

function timeoutSeconds(value: unknown, fallback: number) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.max(value, 1), 60);
}

function truncate(text: string, max: number) {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[truncated ${text.length - max} chars]`;
}

function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function sleep(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export const _debuggerInternals = { commandExists, syncCommandExists, sanitizedEnv };
