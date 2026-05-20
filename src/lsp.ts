import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { resolveFile, resolveWorkspaceFile, type ChangedFile } from "./hashline";

export type LspAction = "status" | "diagnostics" | "definition" | "references" | "symbols" | "hover" | "rename";

type ConfigSource = "default" | "user" | "workspace";

type ServerConfig = {
  command: string;
  args?: string[];
  fileTypes: string[];
  rootMarkers?: string[];
  languageId?: string | Record<string, string>;
  disabled?: boolean;
  trusted?: boolean;
  source?: ConfigSource;
};

type LspConfig = { servers: Record<string, ServerConfig> };

type DocumentState = { uri: string; file: string; text: string; version: number; open: boolean };

type Client = {
  key: string;
  proc: ChildProcessWithoutNullStreams;
  seq: number;
  buffer: Buffer;
  pending: Map<number, { resolve: (value: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>;
  diagnostics: Map<string, { version?: number; diagnostics: any[] }>;
  documents: Map<string, DocumentState>;
  capabilities: any;
  initialized: boolean;
};

type ResolvedServer = { name: string; config: ServerConfig; root: string };
type TextEdit = { range: any; newText: string };
type NormalizedEdit = { file: string; uri: string; edits: TextEdit[]; beforeText: string; beforeHash: string; version?: number };
type RenamePreview = {
  token: string;
  expiresAt: number;
  serverKey: string;
  file: string;
  position: { line: number; character: number };
  newName: string;
  digest: string;
  edits: NormalizedEdit[];
  ineligibleReasons: string[];
};

const clients = new Map<string, Client>();
const renamePreviews = new Map<string, RenamePreview>();

const DEFAULTS: LspConfig = {
  servers: {
    tsgo: {
      command: "tsgo",
      args: ["--lsp", "--stdio"],
      fileTypes: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"],
      rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json"],
      languageId: { ".ts": "typescript", ".tsx": "typescriptreact", ".js": "javascript", ".jsx": "javascriptreact", ".mjs": "javascript", ".cjs": "javascript" },
      source: "default",
      trusted: true,
    },
    pyrefly: {
      command: "pyrefly",
      args: ["lsp"],
      fileTypes: [".py"],
      rootMarkers: ["pyrefly.toml", "pyproject.toml", ".git"],
      languageId: "python",
      source: "default",
      trusted: true,
    },
    rust: { command: "rust-analyzer", args: [], fileTypes: [".rs"], rootMarkers: ["Cargo.toml"], languageId: "rust", source: "default", trusted: true },
    go: { command: "gopls", args: [], fileTypes: [".go"], rootMarkers: ["go.mod"], languageId: "go", source: "default", trusted: true },
    clangd: { command: "clangd", args: [], fileTypes: [".c", ".cc", ".cpp", ".cxx", ".h", ".hpp"], rootMarkers: ["compile_commands.json", "CMakeLists.txt", ".clangd"], languageId: "cpp", source: "default", trusted: true },
  },
};

export async function runLsp(cwd: string, params: {
  action: LspAction;
  file?: string;
  line?: number;
  column?: number;
  symbol?: string;
  query?: string;
  newName?: string;
  new_name?: string;
  apply?: boolean;
  previewToken?: string;
  timeout?: number;
}) {
  const config = await loadConfig(cwd);
  if (params.action === "status") return status(cwd, config);

  if (!params.file) throw new Error("lsp file required for this action.");
  const file = await resolveWorkspaceFile(cwd, params.file);
  const server = resolveServer(cwd, file, config);
  if (!server) throw new Error(`No LSP server configured for ${path.extname(file)}. Add ~/.pi/agent/lsp.json or .pi/lsp.json.`);

  if (params.action === "rename") return rename(cwd, server, file, params);

  if (!isTrusted(server)) throw new Error(`LSP server ${server.name} from workspace config is untrusted. Add trusted: true in user config to allow manual actions.`);
  if (!(await commandExists(server.config.command))) throw new Error(`LSP server not found: ${server.config.command}. Install it or edit lsp config.`);

  const client = await getClient(server, params.timeout ?? 20);
  const text = await fsp.readFile(file, "utf8");
  await syncDocument(client, server, file, text, params.timeout ?? 20);

  const uri = fileToUri(file);
  if (params.action === "diagnostics") return waitAndFormatDiagnostics(client, params.file, uri, client.documents.get(uri)?.version, params.timeout ?? 20);
  if (params.action === "symbols") {
    const result = await request(client, "textDocument/documentSymbol", { textDocument: { uri } }, params.timeout ?? 20);
    return formatSymbols(params.file, result ?? []);
  }

  const position = resolvePosition(text, params.line ?? 1, params.column, params.symbol);
  if (params.action === "definition") return formatLocations(cwd, "Definitions", await request(client, "textDocument/definition", { textDocument: { uri }, position }, params.timeout ?? 20));
  if (params.action === "references") return formatLocations(cwd, "References", await request(client, "textDocument/references", { textDocument: { uri }, position, context: { includeDeclaration: true } }, params.timeout ?? 20));
  if (params.action === "hover") return formatHover(await request(client, "textDocument/hover", { textDocument: { uri }, position }, params.timeout ?? 20));

  throw new Error(`Unsupported lsp action: ${params.action}`);
}

export async function syncChangedFilesWithDiagnostics(cwd: string, changedFiles: ChangedFile[], timeout = 8): Promise<string> {
  if (changedFiles.length === 0) return "";
  const config = await loadConfig(cwd);
  const rows: string[] = [];
  for (const changed of changedFiles) {
    const server = resolveServer(cwd, changed.absolute, config);
    const rel = path.relative(cwd, changed.absolute) || changed.file;
    if (!server) { rows.push(`${rel}: diagnostics unavailable (no matching LSP server)`); continue; }
    if (!isTrusted(server)) { rows.push(`${rel}: diagnostics skipped (untrusted workspace LSP server: ${server.name})`); continue; }
    if (!(await commandExists(server.config.command))) { rows.push(`${rel}: diagnostics unavailable (${server.config.command} not found)`); continue; }
    try {
      const client = await getClient(server, timeout);
      await syncDocument(client, server, changed.absolute, changed.afterText, timeout);
      const uri = fileToUri(changed.absolute);
      rows.push(await waitAndFormatDiagnostics(client, rel, uri, client.documents.get(uri)?.version, timeout));
    } catch (err: any) {
      rows.push(`${rel}: diagnostics failed: ${err?.message ?? String(err)}`);
    }
  }
  return rows.length ? `\n\nLSP diagnostics:\n${rows.join("\n")}` : "";
}

async function rename(cwd: string, server: ResolvedServer, file: string, params: any) {
  const timeout = params.timeout ?? 20;
  const newName = params.newName ?? params.new_name;
  if (!newName || typeof newName !== "string") throw new Error("lsp rename requires newName.");
  if (!isTrusted(server)) throw new Error(`Rename blocked: LSP server ${server.name} from workspace config is untrusted.`);
  if (!(await commandExists(server.config.command))) throw new Error(`LSP server not found: ${server.config.command}. Install it or edit lsp config.`);

  if (params.apply) return applyRenamePreview(cwd, params.previewToken, timeout);

  const client = await getClient(server, timeout);
  const text = await fsp.readFile(file, "utf8");
  await syncDocument(client, server, file, text, timeout);
  const uri = fileToUri(file);
  const position = resolvePosition(text, params.line ?? 1, params.column, params.symbol);
  if (!client.capabilities?.renameProvider) throw new Error(`LSP server ${server.name} does not advertise rename support.`);
  const renameProvider = client.capabilities.renameProvider;
  if (renameProvider?.prepareProvider) await request(client, "textDocument/prepareRename", { textDocument: { uri }, position }, timeout);

  const workspaceEdit = await request(client, "textDocument/rename", { textDocument: { uri }, position, newName }, timeout);
  const normalized = await normalizeWorkspaceEdit(cwd, workspaceEdit);
  const ineligibleReasons = collectIneligibleReasons(cwd, normalized);
  const token = randomBytes(16).toString("hex");
  const preview: RenamePreview = {
    token,
    expiresAt: Date.now() + 5 * 60_000,
    serverKey: client.key,
    file,
    position,
    newName,
    digest: digestPreview(normalized),
    edits: normalized,
    ineligibleReasons,
  };
  renamePreviews.set(token, preview);
  return formatRenamePreview(cwd, preview);
}

async function applyRenamePreview(cwd: string, token: string | undefined, timeout: number) {
  if (!token) throw new Error("Rename apply requires previewToken from a prior preview.");
  const preview = renamePreviews.get(token);
  if (!preview) throw new Error("Rename previewToken is unknown or expired. Run rename preview again.");
  if (Date.now() > preview.expiresAt) { renamePreviews.delete(token); throw new Error("Rename previewToken expired. Run rename preview again."); }
  if (preview.ineligibleReasons.length) throw new Error(`Rename preview is not eligible for apply: ${preview.ineligibleReasons.join("; ")}`);

  for (const edit of preview.edits) {
    const current = await fsp.readFile(edit.file, "utf8");
    if (digestText(current.replace(/\r\n/g, "\n")) !== edit.beforeHash) throw new Error(`Rename target changed since preview: ${path.relative(cwd, edit.file)}`);
    validateNoOverlappingTextEdits(edit.edits);
  }

  const backups: Array<{ file: string; raw: string }> = [];
  try {
    for (const edit of preview.edits) {
      const raw = await fsp.readFile(edit.file, "utf8");
      backups.push({ file: edit.file, raw });
      const bom = raw.startsWith("\uFEFF");
      const body = (bom ? raw.slice(1) : raw).replace(/\r\n/g, "\n");
      const lineEnding: "\n" | "\r\n" = raw.includes("\r\n") ? "\r\n" : "\n";
      const next = applyTextEdits(body, edit.edits);
      await fsp.writeFile(edit.file, (bom ? "\uFEFF" : "") + next.replace(/\n/g, lineEnding), "utf8");
    }
  } catch (err) {
    for (const backup of backups.reverse()) {
      try { await fsp.writeFile(backup.file, backup.raw, "utf8"); } catch { /* best effort */ }
    }
    throw err;
  }
  renamePreviews.delete(token);

  const changed: ChangedFile[] = [];
  for (const edit of preview.edits) {
    const afterRaw = await fsp.readFile(edit.file, "utf8");
    changed.push({ file: path.relative(cwd, edit.file), absolute: edit.file, beforeText: edit.beforeText, afterText: afterRaw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"), lineEnding: afterRaw.includes("\r\n") ? "\r\n" : "\n", bom: afterRaw.startsWith("\uFEFF") });
  }
  const diagnostics = await syncChangedFilesWithDiagnostics(cwd, changed, timeout);
  return `Rename applied: ${preview.edits.length} file(s), ${preview.edits.reduce((n, e) => n + e.edits.length, 0)} edit(s).${diagnostics}`;
}

async function loadConfig(cwd: string): Promise<LspConfig> {
  const merged: LspConfig = { servers: { ...DEFAULTS.servers } };
  const userPath = path.join(process.env.HOME ?? "", ".pi/agent/lsp.json");
  const workspacePath = path.join(cwd, ".pi/lsp.json");
  for (const [file, source] of [[userPath, "user"], [workspacePath, "workspace"]] as const) {
    try {
      const parsed = JSON.parse(await fsp.readFile(file, "utf8"));
      if (parsed?.servers && typeof parsed.servers === "object") {
        for (const [name, cfg] of Object.entries(parsed.servers as Record<string, ServerConfig>)) {
          merged.servers[name] = { ...cfg, source, trusted: source === "user" ? cfg.trusted !== false : cfg.trusted === true };
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
  return merged;
}

function status(cwd: string, config: LspConfig) {
  const rows = Object.entries(config.servers).map(([name, cfg]) => {
    const exists = syncCommandExists(cfg.command) ? "found" : "missing";
    const disabled = cfg.disabled ? "disabled" : "enabled";
    const trust = isTrusted({ name, config: cfg, root: cwd }) ? "trusted" : "untrusted";
    return `${name}: ${disabled}, ${exists}, ${trust}, ${cfg.source ?? "default"}, ${cfg.command} ${(cfg.args ?? []).join(" ")} [${cfg.fileTypes.join(", ")}]`;
  });
  const running = [...clients.keys()].map((k) => `running: ${k}`);
  return [`LSP status for ${cwd}`, ...rows, ...running].join("\n");
}

function resolveServer(cwd: string, file: string, config: LspConfig): ResolvedServer | undefined {
  const ext = path.extname(file);
  for (const [name, cfg] of Object.entries(config.servers)) {
    if (cfg.disabled) continue;
    if (!cfg.fileTypes?.includes(ext)) continue;
    return { name, config: cfg, root: findRoot(path.dirname(file), cfg.rootMarkers ?? [], cwd) };
  }
  return undefined;
}

function findRoot(start: string, markers: string[], fallback: string): string {
  let dir = start;
  while (true) {
    if (markers.some((m) => fs.existsSync(path.join(dir, m)))) return dir;
    const next = path.dirname(dir);
    if (next === dir) return fallback;
    dir = next;
  }
}

async function getClient(server: ResolvedServer, timeout: number): Promise<Client> {
  const key = `${server.name}:${server.root}`;
  const existing = clients.get(key);
  if (existing) return existing;

  const proc = spawn(server.config.command, server.config.args ?? [], { cwd: server.root, stdio: "pipe" });
  const client: Client = { key, proc, seq: 1, buffer: Buffer.alloc(0), pending: new Map(), diagnostics: new Map(), documents: new Map(), capabilities: {}, initialized: false };
  clients.set(key, client);
  proc.stdout.on("data", (chunk) => onData(client, chunk));
  proc.stderr.on("data", () => {});
  proc.on("exit", () => clients.delete(key));

  const result = await request(client, "initialize", {
    processId: process.pid,
    rootUri: fileToUri(server.root),
    capabilities: { textDocument: { synchronization: { didSave: true } }, workspace: { workspaceFolders: true } },
    workspaceFolders: [{ uri: fileToUri(server.root), name: path.basename(server.root) }],
  }, timeout);
  client.capabilities = result?.capabilities ?? {};
  notify(client, "initialized", {});
  client.initialized = true;
  return client;
}

function onData(client: Client, chunk: Buffer) {
  client.buffer = Buffer.concat([client.buffer, chunk]);
  while (true) {
    const headerEnd = client.buffer.indexOf("\r\n\r\n");
    if (headerEnd < 0) return;
    const header = client.buffer.slice(0, headerEnd).toString("utf8");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) return;
    const length = Number(match[1]);
    const start = headerEnd + 4;
    if (client.buffer.length < start + length) return;
    const body = client.buffer.slice(start, start + length).toString("utf8");
    client.buffer = client.buffer.slice(start + length);
    handleMessage(client, JSON.parse(body));
  }
}

function handleMessage(client: Client, msg: any) {
  if (typeof msg.id === "number" && ("result" in msg || "error" in msg)) {
    const pending = client.pending.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    client.pending.delete(msg.id);
    if (msg.error) pending.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
    else pending.resolve(msg.result);
    return;
  }
  if (typeof msg.id === "number" && msg.method) {
    send(client, { jsonrpc: "2.0", id: msg.id, result: null });
    return;
  }
  if (msg.method === "textDocument/publishDiagnostics") {
    client.diagnostics.set(msg.params?.uri, { version: msg.params?.version, diagnostics: msg.params?.diagnostics ?? [] });
  }
}

function request(client: Client, method: string, params: any, timeout: number): Promise<any> {
  const id = client.seq++;
  send(client, { jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.pending.delete(id);
      reject(new Error(`LSP timeout: ${method}`));
    }, Math.max(1, timeout) * 1000);
    client.pending.set(id, { resolve, reject, timer });
  });
}

function notify(client: Client, method: string, params: any) { send(client, { jsonrpc: "2.0", method, params }); }
function send(client: Client, msg: any) { const body = JSON.stringify(msg); client.proc.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`); }

async function syncDocument(client: Client, server: ResolvedServer, file: string, text: string, _timeout: number) {
  const uri = fileToUri(file);
  const lfText = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const existing = client.documents.get(uri);
  if (!existing) {
    const state = { uri, file, text: lfText, version: 1, open: true };
    client.documents.set(uri, state);
    notify(client, "textDocument/didOpen", { textDocument: { uri, languageId: languageIdFor(server.config, file), version: state.version, text: lfText } });
  } else if (existing.text !== lfText) {
    existing.version++;
    existing.text = lfText;
    notify(client, "textDocument/didChange", { textDocument: { uri, version: existing.version }, contentChanges: [{ text: lfText }] });
  }
  const state = client.documents.get(uri)!;
  if (serverSupportsSave(client.capabilities)) notify(client, "textDocument/didSave", { textDocument: { uri }, text: lfText });
  return state;
}

async function waitAndFormatDiagnostics(client: Client, file: string | undefined, uri: string, version: number | undefined, timeout: number) {
  const deadline = Date.now() + Math.min(timeout * 1000, 2500);
  while (Date.now() < deadline) {
    const entry = client.diagnostics.get(uri);
    if (entry && (entry.version === version || entry.version === undefined)) return `${formatDiagnostics(file, entry.diagnostics)}${entry.version === undefined ? " (best-effort freshness)" : ""}`;
    await sleep(100);
  }
  return `${file}: diagnostics pending/stale (timeout waiting for fresh diagnostics)`;
}

async function normalizeWorkspaceEdit(cwd: string, workspaceEdit: any): Promise<NormalizedEdit[]> {
  const byUri = new Map<string, TextEdit[]>();
  const add = (uri: string, edits: TextEdit[]) => byUri.set(uri, [...(byUri.get(uri) ?? []), ...edits]);
  if (workspaceEdit?.changes) for (const [uri, edits] of Object.entries(workspaceEdit.changes)) add(uri, edits as TextEdit[]);
  if (Array.isArray(workspaceEdit?.documentChanges)) {
    for (const change of workspaceEdit.documentChanges) {
      if (change.textDocument?.uri && Array.isArray(change.edits)) add(change.textDocument.uri, change.edits);
      else throw new Error("Rename preview contains unsupported resource operations.");
    }
  }
  const out: NormalizedEdit[] = [];
  for (const [uri, edits] of byUri.entries()) {
    const file = uriToFile(uri);
    const real = await resolveWorkspaceFile(cwd, path.relative(cwd, file));
    const raw = await fsp.readFile(real, "utf8");
    const beforeText = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    out.push({ file: real, uri: fileToUri(real), edits, beforeText, beforeHash: digestText(beforeText) });
  }
  return out;
}

function collectIneligibleReasons(cwd: string, edits: NormalizedEdit[]) {
  const reasons: string[] = [];
  if (!edits.length) return reasons;
  for (const edit of edits) {
    if (!isInside(cwd, edit.file)) reasons.push(`outside workspace: ${edit.file}`);
    try { validateNoOverlappingTextEdits(edit.edits); } catch (err: any) { reasons.push(err.message); }
  }
  return reasons;
}

function validateNoOverlappingTextEdits(edits: TextEdit[]) {
  const ranges = edits.map((e) => ({ start: offsetKey(e.range.start), end: offsetKey(e.range.end) })).sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) if (ranges[i]!.start < ranges[i - 1]!.end) throw new Error("overlapping workspace edits");
}
function offsetKey(pos: any) { return (pos?.line ?? 0) * 1_000_000 + (pos?.character ?? 0); }

function applyTextEdits(text: string, edits: TextEdit[]) {
  const sorted = [...edits].sort((a, b) => offsetFromPosition(text, b.range.start) - offsetFromPosition(text, a.range.start));
  let out = text;
  for (const edit of sorted) {
    const start = offsetFromPosition(out, edit.range.start);
    const end = offsetFromPosition(out, edit.range.end);
    out = out.slice(0, start) + edit.newText + out.slice(end);
  }
  return out;
}

function offsetFromPosition(text: string, pos: any) {
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < (pos?.line ?? 0); i++) offset += (lines[i] ?? "").length + 1;
  return offset + (pos?.character ?? 0);
}

function formatRenamePreview(cwd: string, preview: RenamePreview) {
  const lines = [`Rename preview: ${preview.edits.length} file(s), ${preview.edits.reduce((n, e) => n + e.edits.length, 0)} edit(s).`, `previewToken: ${preview.token}`, `Apply with lsp action=rename apply=true previewToken=<token>.`];
  if (preview.ineligibleReasons.length) lines.push(`Not eligible for apply: ${preview.ineligibleReasons.join("; ")}`);
  for (const edit of preview.edits) lines.push(`- ${path.relative(cwd, edit.file)}: ${edit.edits.length} edit(s)`);
  return lines.join("\n");
}

function digestPreview(edits: NormalizedEdit[]) { return createHash("sha256").update(JSON.stringify(edits.map((e) => ({ file: e.file, beforeHash: e.beforeHash, edits: e.edits })))).digest("hex"); }
function digestText(text: string) { return createHash("sha256").update(text).digest("hex"); }
function isTrusted(server: ResolvedServer) { return server.config.source !== "workspace" || server.config.trusted === true; }
function serverSupportsSave(cap: any) { return !!cap?.textDocumentSync?.save || cap?.textDocumentSync === 1 || cap?.textDocumentSync === 2; }
function languageIdFor(cfg: ServerConfig, file: string) { return typeof cfg.languageId === "object" ? cfg.languageId[path.extname(file)] ?? path.extname(file).slice(1) : cfg.languageId ?? path.extname(file).slice(1); }
function isInside(root: string, target: string) { const rel = path.relative(root, target); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); }

function resolvePosition(text: string, line: number, column?: number, symbol?: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const zeroLine = Math.max(0, line - 1);
  let zeroChar = Math.max(0, (column ?? 1) - 1);
  if (symbol) {
    const hay = lines[zeroLine] ?? "";
    const idx = hay.indexOf(symbol);
    if (idx >= 0) zeroChar = idx;
  }
  return { line: zeroLine, character: zeroChar };
}

function formatDiagnostics(file: string | undefined, diags: any[]) {
  if (!diags.length) return `No diagnostics for ${file}.`;
  return diags.map((d) => {
    const start = d.range?.start;
    const line = start ? start.line + 1 : "?";
    const col = start ? start.character + 1 : "?";
    const severity = ["", "error", "warning", "info", "hint"][d.severity ?? 0] ?? "diagnostic";
    return `${file}:${line}:${col} ${severity}: ${d.message}`;
  }).join("\n");
}

function formatLocations(cwd: string, title: string, result: any) {
  const locs = Array.isArray(result) ? result : result ? [result] : [];
  if (!locs.length) return `${title}: none.`;
  return locs.map((loc) => {
    const uri = loc.uri ?? loc.targetUri;
    const range = loc.range ?? loc.targetSelectionRange ?? loc.targetRange;
    const file = uriToFile(uri);
    const rel = path.relative(cwd, file) || file;
    const line = range?.start ? range.start.line + 1 : "?";
    const col = range?.start ? range.start.character + 1 : "?";
    return `${rel}:${line}:${col}`;
  }).join("\n");
}

function formatSymbols(file: string | undefined, result: any[]) {
  if (!Array.isArray(result) || result.length === 0) return `Symbols: none for ${file}.`;
  const rows: string[] = [];
  const walk = (items: any[], depth: number) => {
    for (const item of items) {
      const range = item.location?.range ?? item.range;
      const line = range?.start ? range.start.line + 1 : "?";
      rows.push(`${"  ".repeat(depth)}${item.name ?? "?"} (${item.kind ?? "?"}) line ${line}`);
      if (Array.isArray(item.children)) walk(item.children, depth + 1);
    }
  };
  walk(result, 0);
  return rows.join("\n");
}

function formatHover(result: any) {
  const c = result?.contents;
  if (!c) return "Hover: none.";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => typeof x === "string" ? x : x.value ?? JSON.stringify(x)).join("\n");
  return c.value ?? JSON.stringify(c);
}

function fileToUri(file: string) { return "file://" + path.resolve(file).split(path.sep).map(encodeURIComponent).join("/"); }
function uriToFile(uri: string) { return decodeURIComponent(uri.replace(/^file:\/\//, "")); }
async function commandExists(cmd: string) { return syncCommandExists(cmd); }
function syncCommandExists(cmd: string) { if (cmd.includes(path.sep)) return fs.existsSync(cmd); return (process.env.PATH ?? "").split(path.delimiter).some((p) => fs.existsSync(path.join(p, cmd))); }
function sleep(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)); }
