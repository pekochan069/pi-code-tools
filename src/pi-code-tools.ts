import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { debugEval, debugRun, debugStack, debugStop } from "./debugger";
import { hashEdit, hashRead, type SnapshotStore } from "./hashline";
import { runLsp, syncChangedFilesWithDiagnostics } from "./lsp";

const snapshots: SnapshotStore = new Map();

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "hash_read",
    label: "Hash Read",
    description: "Read a text file with content-hash line anchors for hash_edit. Use before hash_edit; anchors look like 42ab|text and the anchor is 42ab.",
    promptSnippet: "Use hash_read before hash_edit. Copy anchors exactly from hash_read output; never fabricate anchor hashes.",
    promptGuidelines: [
      "Use hash_read when planning hash_edit patches.",
      "hash_edit anchors must come from latest hash_read output for that file.",
      "Anchor format excludes the |TEXT body: use 12ab, not 12ab|text.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "File path to read." }),
      offset: Type.Optional(Type.Number({ description: "1-indexed start line." })),
      limit: Type.Optional(Type.Number({ description: "Maximum lines to return." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const cwd = ctx.cwd ?? process.cwd();
        const result = await hashRead(cwd, snapshots, params.path, params.offset, params.limit);
        return { content: [{ type: "text", text: result.text }], details: result };
      } catch (err: any) {
        return { content: [{ type: "text", text: `hash_read error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.registerTool({
    name: "hash_edit",
    label: "Hash Edit",
    description: "Apply compact content-hash anchored edits. Patch syntax: @@ PATH, + ANCHOR, < ANCHOR, - A..B, = A..B; payload lines start with >.",
    promptSnippet: [
      "hash_edit patch format:",
      "@@ PATH",
      "+ ANCHOR      insert payload after anchor; + EOF appends",
      "< ANCHOR      insert payload before anchor; < BOF prepends",
      "- A..B        delete inclusive range",
      "= A..B        replace inclusive range; payload lines start with >",
      "Anchors must come from latest hash_read output. Never fabricate anchors.",
    ].join("\n"),
    promptGuidelines: [
      "Call hash_read first unless anchors are already visible in recent context.",
      "Use narrow self-contained edits. Prefer +/< for insertions over wide replacement.",
      "Every inserted/replacement payload line must start with > immediately followed by file content.",
      "If hash_edit reports stale or fabricated anchor, re-run hash_read and rebuild patch.",
    ],
    parameters: Type.Object({
      patch: Type.String({ description: "Hashline patch text." }),
      dryRun: Type.Optional(Type.Boolean({ description: "Validate and preview without writing." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const cwd = ctx.cwd ?? process.cwd();
        const result = await hashEdit(cwd, snapshots, params.patch, params.dryRun ?? false);
        const diagnostics = params.dryRun ? "" : await syncChangedFilesWithDiagnostics(cwd, result.changedFiles);
        return { content: [{ type: "text", text: result.text + diagnostics }], details: { dryRun: params.dryRun ?? false, changedFiles: result.changedFiles.map((file) => file.file) } };
      } catch (err: any) {
        return { content: [{ type: "text", text: `hash_edit error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.registerTool({
    name: "lsp",
    label: "LSP",
    description: "Query language servers for diagnostics, definitions, references, document symbols, hover, status, and guarded rename preview/apply.",
    promptSnippet: "Use lsp for IDE context: diagnostics, definition, references, symbols, hover, status. Rename is preview-first: call action=rename with newName, then apply with apply=true and previewToken only after reviewing preview.",
    promptGuidelines: [
      "Use lsp status to see configured, missing, and untrusted language servers.",
      "Use lsp diagnostics after code changes or when compiler errors are suspected.",
      "Use definition/references/symbols/hover for code navigation instead of broad grep when exact symbol context matters.",
      "For rename, preview first. Never set apply=true without previewToken returned by a prior preview.",
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("status"),
        Type.Literal("diagnostics"),
        Type.Literal("definition"),
        Type.Literal("references"),
        Type.Literal("symbols"),
        Type.Literal("hover"),
        Type.Literal("rename"),
      ]),
      file: Type.Optional(Type.String({ description: "File path for file-based LSP actions." })),
      line: Type.Optional(Type.Number({ description: "1-indexed line number." })),
      column: Type.Optional(Type.Number({ description: "1-indexed column number." })),
      symbol: Type.Optional(Type.String({ description: "Optional text on the line used to resolve column." })),
      query: Type.Optional(Type.String({ description: "Reserved for future symbol filtering." })),
      newName: Type.Optional(Type.String({ description: "New symbol name for rename preview/apply." })),
      new_name: Type.Optional(Type.String({ description: "Alias for newName." })),
      apply: Type.Optional(Type.Boolean({ description: "For rename only: apply a previously previewed rename when previewToken is valid." })),
      previewToken: Type.Optional(Type.String({ description: "Token returned by rename preview; required with apply=true." })),
      timeout: Type.Optional(Type.Number({ description: "Timeout in seconds." })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const cwd = ctx.cwd ?? process.cwd();
        const text = await runLsp(cwd, params as any);
        return { content: [{ type: "text", text }], details: { action: params.action } };
      } catch (err: any) {
        return { content: [{ type: "text", text: `lsp error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.registerTool({
    name: "debug_run",
    label: "Debug Run",
    description: "Launch one local Python/JS/TS debug session. Local files only; Python uses debugpy, JS/TS prefers Bun with Node fallback.",
    promptSnippet: "Use debug_run to launch a local Python/JS/TS program under debugger control. This executes local workspace code with user privileges, not a sandbox. Always call debug_stop when done.",
    promptGuidelines: [
      "Use debug_run when runtime stack state beats print/log inspection.",
      "Pass a workspace file path plus args array; never pass shell commands, URLs, PIDs, hosts, or ports.",
      "Default JS/TS runtime is Bun with Node fallback. Deno, browser debugging, remote attach, and PID attach are out of scope.",
      "Call debug_stop after inspection or failed startup to clean up processes.",
    ],
    parameters: Type.Object({
      path: Type.String({ description: "Workspace file to launch under debugger control." }),
      args: Type.Optional(Type.Array(Type.String(), { description: "Program arguments as argv entries, not shell text." })),
      runtime: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("python"), Type.Literal("bun"), Type.Literal("node"), Type.Literal("deno")], { description: "Runtime preference. auto chooses Python by extension or Bun-first for JS/TS." })),
      mode: Type.Optional(Type.Union([Type.Literal("stopOnEntry"), Type.Literal("runUntilException")], { description: "Launch stopped at entry by default, or run until uncaught exception/exited." })),
      timeout: Type.Optional(Type.Number({ description: "Startup timeout in seconds." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const result = await debugRun(ctx.cwd ?? process.cwd(), params as any, signal);
        return { content: [{ type: "text", text: result.text }], details: result.details };
      } catch (err: any) {
        return { content: [{ type: "text", text: `debug_run error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.registerTool({
    name: "debug_stack",
    label: "Debug Stack",
    description: "Inspect the active local debug session stack/status.",
    promptSnippet: "Use debug_stack after debug_run to inspect stopped stack frames or current process status.",
    promptGuidelines: [
      "Use debug_stack for status and frames from the active local debug session.",
      "If the program is running or exited, stack output may be unavailable; call debug_stop when done.",
    ],
    parameters: Type.Object({
      timeout: Type.Optional(Type.Number({ description: "Request timeout in seconds." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const result = await debugStack(ctx.cwd ?? process.cwd(), params as any);
        return { content: [{ type: "text", text: result.text }], details: result.details };
      } catch (err: any) {
        return { content: [{ type: "text", text: `debug_stack error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.registerTool({
    name: "debug_eval",
    label: "Debug Eval",
    description: "Evaluate an expression in the active stopped debugger frame. Sharp tool: requires trusted user config plus allowEval per call.",
    promptSnippet: "Use debug_eval only when stack inspection is insufficient. Eval can execute code. Requires trusted user/global config and allowEval: true on each call.",
    promptGuidelines: [
      "Never call debug_eval implicitly. Try debug_stack first.",
      "Eval requires an active stopped frame, trusted user/global enablement, and allowEval: true per call.",
      "Expressions can have side effects, especially in Python or JS getters/proxies. Keep expressions small and read-oriented.",
    ],
    parameters: Type.Object({
      expression: Type.String({ description: "Expression to evaluate in the current stopped frame." }),
      allowEval: Type.Boolean({ description: "Must be true for this call; eval is refused otherwise." }),
      timeout: Type.Optional(Type.Number({ description: "Eval timeout in seconds." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const result = await debugEval(ctx.cwd ?? process.cwd(), params as any);
        return { content: [{ type: "text", text: result.text }], details: result.details };
      } catch (err: any) {
        return { content: [{ type: "text", text: `debug_eval error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.registerTool({
    name: "debug_stop",
    label: "Debug Stop",
    description: "Stop the active local debug session and clean up debugger/debuggee processes.",
    promptSnippet: "Use debug_stop after debug_run/debug_stack/debug_eval, including failed or exited sessions, to clean up debugger processes.",
    promptGuidelines: [
      "Call debug_stop when done inspecting runtime state.",
      "debug_stop is safe if the debuggee already exited or no session is active.",
    ],
    parameters: Type.Object({
      timeout: Type.Optional(Type.Number({ description: "Stop timeout in seconds before kill escalation." })),
    }, { additionalProperties: false }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }], details: {} };
      try {
        const result = await debugStop(ctx.cwd ?? process.cwd(), params as any);
        return { content: [{ type: "text", text: result.text }], details: result.details };
      } catch (err: any) {
        return { content: [{ type: "text", text: `debug_stop error: ${err?.message ?? String(err)}` }], details: { error: String(err?.message ?? err) } };
      }
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.notify("pi-code-tools loaded: hash_read, hash_edit, lsp, debug_run, debug_stack, debug_eval, debug_stop", "info");
  });
}
