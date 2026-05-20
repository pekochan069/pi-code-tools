# pi-code-tools

Small extraction inspired by `can1357/oh-my-pi`, without installing the full fork.

## Tools

### `hash_read`

Reads a workspace file with line anchors:

```text
12ab|const x = 1;
```

Use anchor `12ab` in `hash_edit` patches. `hash_read` stores a snapshot; `hash_edit` requires anchors from the latest visible snapshot and rejects stale, hidden, or out-of-workspace targets.

### `hash_edit`

Patch syntax:

```text
@@ src/file.ts
= 12ab..12ab
>const x = 2;
+ 18cd
>new line after anchor
< 1aa
>new line before anchor
- 30zz..32yy
```

Operations:

- `+ ANCHOR` insert after anchor; `+ EOF` append.
- `< ANCHOR` insert before anchor; `< BOF` prepend.
- `- A..B` delete inclusive range.
- `= A..B` replace inclusive range.
- Payload lines start with `>` immediately followed by file content.

Safety:

- Target paths must resolve under the active workspace root.
- Symlink escapes, directories, binary files, missing snapshots, stale snapshots, hidden anchors, and overlapping ranges are rejected.
- Multi-file edits preflight before writes and roll back best-effort on late write failure.
- Successful non-dry-run edits try LSP write-through diagnostics when a trusted server is available.

### `lsp`

LSP actions:

- `status`
- `diagnostics`
- `definition`
- `references`
- `symbols`
- `hover`
- `rename`

Rename is guarded:

1. Preview first:

```json
{ "action": "rename", "file": "src/file.ts", "line": 10, "symbol": "oldName", "newName": "newName" }
```

2. Review preview output and use returned `previewToken`.
3. Apply explicitly:

```json
{ "action": "rename", "file": "src/file.ts", "line": 10, "symbol": "oldName", "newName": "newName", "apply": true, "previewToken": "..." }
```

Direct `apply: true` without `previewToken` is rejected.

Optional config:

```json
{
  "servers": {
    "tsgo": {
      "command": "tsgo",
      "args": ["--lsp", "--stdio"],
      "fileTypes": [".ts", ".tsx", ".js", ".jsx"],
      "rootMarkers": ["package.json", "tsconfig.json"],
      "languageId": {
        ".ts": "typescript",
        ".tsx": "typescriptreact",
        ".js": "javascript",
        ".jsx": "javascriptreact"
      }
    },
    "pyrefly": {
      "command": "pyrefly",
      "args": ["lsp"],
      "fileTypes": [".py"],
      "rootMarkers": ["pyrefly.toml", "pyproject.toml", ".git"],
      "languageId": "python"
    }
  }
}
```

Place config at `.pi/lsp.json` or `~/.pi/agent/lsp.json`.

Trust policy:

- Built-in defaults are trusted.
- User config (`~/.pi/agent/lsp.json`) is trusted unless `trusted: false`.
- Workspace config (`.pi/lsp.json`) is untrusted unless `trusted: true`; automatic write-through diagnostics skip untrusted workspace commands.

### Debugger tools

Small local debugger MVP:

- `debug_run`: launch one local Python/JS/TS workspace file under debugger control.
- `debug_stack`: inspect active session status and stack frames.
- `debug_eval`: evaluate in the active stopped frame. Sharp tool; refused unless trusted user config enables eval and the call sets `allowEval: true`.
- `debug_stop`: stop the active session and clean up debugger/debuggee processes.

Runtime support:

- Python uses `debugpy`. If missing, install it in the active interpreter with `python -m pip install debugpy`.
- JS/TS defaults to Bun when available, then Node fallback.
- Deno, browser/Chrome debugging, remote hosts/ports, and PID attach are out of scope.

Example:

```json
{ "path": "scripts/job.py", "args": ["--dry-run"], "runtime": "python" }
```

Then inspect and clean up:

```json
{}
```

Use the empty input with `debug_stack` or `debug_stop`.

Eval is disabled by default. To enable it, create trusted user config:

```json
{ "enableEval": true }
```

at `~/.pi/agent/debugger.json`, then call `debug_eval` with `allowEval: true`:

```json
{ "expression": "some_value", "allowEval": true }
```

Warnings:

- `debug_run` executes local workspace code with local user privileges. It is not a sandbox.
- `debug_eval` can have side effects even when scoped to a frame, especially in Python properties or JS getters/proxies.
- Always call `debug_stop` after inspection, including failed or exited sessions.

Smoke tests:

```bash
cd extensions/pi-code-tools
bun test-hashline.ts
bun test-debugger.ts
```

## Notes

- Hashline implementation is clean-room/minimal; not a full oh-my-pi port.
- LSP rename supports text edits from `changes` and text-document `documentChanges`; unsupported resource operations fail closed.
