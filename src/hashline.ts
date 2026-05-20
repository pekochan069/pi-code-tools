import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash } from "node:crypto";

export type Snapshot = {
  path: string;
  text: string;
  lineEnding: "\n" | "\r\n";
  bom: boolean;
  digest: string;
  lineCount: number;
  visibleRanges: Array<{ start: number; end: number }>;
  anchors: Set<string>;
};

export type ChangedFile = {
  file: string;
  absolute: string;
  beforeText: string;
  afterText: string;
  lineEnding: "\n" | "\r\n";
  bom: boolean;
};

export type HashEditResult = {
  text: string;
  changedFiles: ChangedFile[];
};

export type SnapshotStore = Map<string, Snapshot>;

type Anchor = { line: number; hash: string };
type Cursor = Anchor | "BOF" | "EOF";
type Op =
  | { kind: "insertAfter"; target: Cursor; payload: string[] }
  | { kind: "insertBefore"; target: Cursor; payload: string[] }
  | { kind: "delete"; start: Anchor; end: Anchor }
  | { kind: "replace"; start: Anchor; end: Anchor; payload: string[] };

type Section = { file: string; ops: Op[] };
type PreparedSection = Section & {
  absolute: string;
  raw: string;
  bom: boolean;
  lineEnding: "\n" | "\r\n";
  beforeText: string;
  beforeLines: string[];
  afterText: string;
  afterLines: string[];
};

const BODY_SEP = "|";
const PAYLOAD_SEP = ">";
const ANCHOR_RE = /^(\d+)([a-z0-9]{2})$/i;

export function resolveFile(cwd: string, inputPath: string): string {
  const expanded = inputPath.startsWith("~/")
    ? path.join(process.env.HOME ?? "", inputPath.slice(2))
    : inputPath;
  return path.resolve(cwd, expanded);
}

export async function resolveWorkspaceFile(cwd: string, inputPath: string): Promise<string> {
  const root = await fs.realpath(cwd);
  const resolved = resolveFile(root, inputPath);
  let real: string;
  try {
    real = await fs.realpath(resolved);
  } catch (err: any) {
    if (err?.code === "ENOENT") throw new Error(`File does not exist: ${inputPath}`);
    throw err;
  }
  if (!isInside(root, real)) throw new Error(`Path outside workspace is not allowed: ${inputPath}`);
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new Error(`Path is not a regular file: ${inputPath}`);
  return real;
}

export function computeLineHash(line: string): string {
  const normalized = line.replace(/\r/g, "").trimEnd();
  const digest = createHash("sha1").update(normalized).digest();
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const n = ((digest[0] ?? 0) << 8) | (digest[1] ?? 0);
  return alphabet[Math.floor(n / alphabet.length) % alphabet.length] + alphabet[n % alphabet.length];
}

export function formatHashLine(lineNumber: number, line: string): string {
  return `${lineNumber}${computeLineHash(line)}${BODY_SEP}${line}`;
}

export async function hashRead(cwd: string, snapshots: SnapshotStore, filePath: string, offset = 1, limit?: number) {
  const absolute = await resolveWorkspaceFile(cwd, filePath);
  const rawBuffer = await fs.readFile(absolute);
  rejectBinary(rawBuffer, filePath);
  const raw = rawBuffer.toString("utf8");
  const bom = raw.startsWith("\uFEFF");
  const text = bom ? raw.slice(1) : raw;
  const lineEnding: "\n" | "\r\n" = text.includes("\r\n") ? "\r\n" : "\n";
  const lfText = text.replace(/\r\n/g, "\n");

  const lines = splitLines(lfText);
  const start = Math.max(1, offset || 1);
  const max = limit && limit > 0 ? limit : lines.length;
  const end = Math.min(lines.length, start + max - 1);
  const visibleLines = lines.slice(start - 1, end);
  const visible = visibleLines.map((line, idx) => formatHashLine(start + idx, line));
  const anchors = new Set(visibleLines.map((line, idx) => `${start + idx}${computeLineHash(line)}`));
  const truncated = end < lines.length;

  snapshots.set(absolute, {
    path: absolute,
    text: lfText,
    lineEnding,
    bom,
    digest: digestText(lfText),
    lineCount: lines.length,
    visibleRanges: [{ start, end }],
    anchors,
  });

  return {
    absolute,
    lineCount: lines.length,
    start,
    end,
    truncated,
    text: [
      `Anchored read: ${filePath} (${start}-${end}/${lines.length})`,
      "Use anchors exactly as shown with hash_edit. Format: LINEHASH|TEXT; anchor excludes |TEXT.",
      truncated ? "Output truncated. Re-run hash_read with higher offset/limit before editing hidden lines." : "",
      ...visible,
    ].filter(Boolean).join("\n"),
  };
}

export async function hashEdit(cwd: string, snapshots: SnapshotStore, patch: string, dryRun = false): Promise<HashEditResult> {
  const sections = parsePatch(patch);
  if (sections.length === 0) throw new Error("No hashline sections found. Start each section with `@@ PATH`.");

  const prepared = await prepareSections(cwd, snapshots, sections);
  const results: string[] = [];
  const written: Array<{ absolute: string; raw: string }> = [];

  if (!dryRun) {
    try {
      for (const section of prepared) {
        const out = (section.bom ? "\uFEFF" : "") + section.afterText.replace(/\n/g, section.lineEnding);
        await fs.writeFile(section.absolute, out, "utf8");
        written.push({ absolute: section.absolute, raw: section.raw });
      }
    } catch (err) {
      await rollbackWrites(written);
      throw err;
    }
  }

  for (const section of prepared) {
    if (!dryRun) {
      snapshots.set(section.absolute, buildSnapshot(section.absolute, section.afterText, section.lineEnding, section.bom));
    }
    const diff = compactDiff(section.beforeLines, section.afterLines);
    results.push(`${dryRun ? "Would edit" : "Edited"}: ${section.file} (${section.beforeLines.length} -> ${section.afterLines.length} lines)\n${diff}`);
  }

  return {
    text: results.join("\n\n"),
    changedFiles: dryRun ? [] : prepared.filter((section) => section.beforeText !== section.afterText).map((section) => ({
      file: section.file,
      absolute: section.absolute,
      beforeText: section.beforeText,
      afterText: section.afterText,
      lineEnding: section.lineEnding,
      bom: section.bom,
    })),
  };
}

function buildSnapshot(absolute: string, text: string, lineEnding: "\n" | "\r\n", bom: boolean): Snapshot {
  const lines = splitLines(text);
  return {
    path: absolute,
    text,
    lineEnding,
    bom,
    digest: digestText(text),
    lineCount: lines.length,
    visibleRanges: [{ start: 1, end: lines.length }],
    anchors: new Set(lines.map((line, idx) => `${idx + 1}${computeLineHash(line)}`)),
  };
}

async function prepareSections(cwd: string, snapshots: SnapshotStore, sections: Section[]): Promise<PreparedSection[]> {
  const seen = new Set<string>();
  const prepared: PreparedSection[] = [];
  for (const section of sections) {
    const absolute = await resolveWorkspaceFile(cwd, section.file);
    if (seen.has(absolute)) throw new Error(`Multiple hash_edit sections for one file are not supported yet: ${section.file}`);
    seen.add(absolute);

    const rawBuffer = await fs.readFile(absolute);
    rejectBinary(rawBuffer, section.file);
    const raw = rawBuffer.toString("utf8");
    const bom = raw.startsWith("\uFEFF");
    const decoded = bom ? raw.slice(1) : raw;
    const lineEnding: "\n" | "\r\n" = decoded.includes("\r\n") ? "\r\n" : "\n";
    const beforeText = decoded.replace(/\r\n/g, "\n");
    const beforeLines = splitLines(beforeText);

    validateSnapshot(snapshots.get(absolute), beforeText, section);
    validateNoOverlaps(section.ops);
    const afterLines = applyOps(beforeLines, section.ops);
    const afterText = joinLines(afterLines, beforeText.endsWith("\n"));
    prepared.push({ ...section, absolute, raw, bom, lineEnding, beforeText, beforeLines, afterText, afterLines });
  }
  return prepared;
}

function validateSnapshot(snapshot: Snapshot | undefined, currentText: string, section: Section) {
  if (!snapshot) throw new Error(`No hash_read snapshot for ${section.file}. Run hash_read first.`);
  if (snapshot.digest !== digestText(currentText)) throw new Error(`File changed since hash_read: ${section.file}. Re-run hash_read.`);
  const anchors = getOpAnchors(section.ops);
  for (const anchor of anchors) {
    const tag = `${anchor.line}${anchor.hash}`;
    if (!snapshot.anchors.has(tag)) throw new Error(`Anchor ${tag} was not visible in latest hash_read output for ${section.file}. Re-run hash_read with offset/limit covering that line.`);
  }
}

function getOpAnchors(ops: Op[]): Anchor[] {
  const anchors: Anchor[] = [];
  for (const op of ops) {
    if (op.kind === "insertAfter" || op.kind === "insertBefore") {
      if (typeof op.target === "object") anchors.push(op.target);
    } else {
      anchors.push(op.start, op.end);
    }
  }
  return anchors;
}

function validateNoOverlaps(ops: Op[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const op of ops) {
    if (op.kind === "delete" || op.kind === "replace") ranges.push({ start: op.start.line, end: op.end.line });
  }
  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i]!.start <= ranges[i - 1]!.end) throw new Error(`Overlapping hash_edit ranges: ${ranges[i - 1]!.start}..${ranges[i - 1]!.end} and ${ranges[i]!.start}..${ranges[i]!.end}`);
  }
}

async function rollbackWrites(written: Array<{ absolute: string; raw: string }>) {
  for (const item of written.reverse()) {
    try { await fs.writeFile(item.absolute, item.raw, "utf8"); } catch { /* best effort */ }
  }
}

function splitLines(text: string): string[] {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (body.length === 0) return [];
  return body.split("\n");
}

function joinLines(lines: string[], trailingNewline: boolean): string {
  return lines.join("\n") + (trailingNewline && lines.length > 0 ? "\n" : "");
}

function parsePatch(patch: string): Section[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const sections: Section[] = [];
  let current: Section | undefined;
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i] ?? "";
    const line = raw.trimEnd();
    if (line.trim() === "") { i++; continue; }

    if (line.startsWith("@@ ")) {
      current = { file: line.slice(3).trim(), ops: [] };
      if (!current.file) throw new Error("Hashline header missing path.");
      sections.push(current);
      i++;
      continue;
    }

    if (!current) throw new Error(`Operation before file header: ${line}`);

    const opChar = line[0];
    const rest = line.slice(1).trim();
    if (!["+", "<", "-", "="].includes(opChar)) throw new Error(`Unknown hashline op: ${line}`);

    const payload: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const p = lines[j] ?? "";
      if (p.startsWith(PAYLOAD_SEP)) {
        payload.push(p.slice(PAYLOAD_SEP.length));
        j++;
        continue;
      }
      break;
    }

    if (opChar === "+") current.ops.push({ kind: "insertAfter", target: parseCursor(rest), payload });
    if (opChar === "<") current.ops.push({ kind: "insertBefore", target: parseCursor(rest), payload });
    if (opChar === "-") {
      const [start, end] = parseRange(rest);
      current.ops.push({ kind: "delete", start, end });
      if (payload.length) throw new Error("Delete op cannot have payload lines.");
    }
    if (opChar === "=") {
      const [start, end] = parseRange(rest);
      current.ops.push({ kind: "replace", start, end, payload });
    }
    i = j;
  }

  return sections;
}

function parseCursor(raw: string): Cursor {
  if (raw === "BOF" || raw === "EOF") return raw;
  return parseAnchor(raw);
}

function parseRange(raw: string): [Anchor, Anchor] {
  const parts = raw.split("..").map((s) => s.trim()).filter(Boolean);
  if (parts.length === 1) return [parseAnchor(parts[0]!), parseAnchor(parts[0]!)];
  if (parts.length === 2) return [parseAnchor(parts[0]!), parseAnchor(parts[1]!)];
  throw new Error(`Bad range: ${raw}`);
}

function parseAnchor(raw: string): Anchor {
  const m = ANCHOR_RE.exec(raw);
  if (!m) throw new Error(`Bad anchor: ${raw}. Expected e.g. 12ab.`);
  return { line: Number(m[1]), hash: m[2]!.toLowerCase() };
}

function applyOps(original: string[], ops: Op[]): string[] {
  for (const op of ops) validateOp(original, op);

  const edits: Array<{ start: number; deleteCount: number; insert: string[]; order: number }> = [];
  ops.forEach((op, order) => {
    if (op.kind === "insertAfter") {
      const index = op.target === "EOF" ? original.length : op.target === "BOF" ? 0 : op.target.line;
      edits.push({ start: index, deleteCount: 0, insert: op.payload, order });
    } else if (op.kind === "insertBefore") {
      const index = op.target === "BOF" ? 0 : op.target === "EOF" ? original.length : op.target.line - 1;
      edits.push({ start: index, deleteCount: 0, insert: op.payload, order });
    } else if (op.kind === "delete") {
      edits.push({ start: op.start.line - 1, deleteCount: op.end.line - op.start.line + 1, insert: [], order });
    } else {
      edits.push({ start: op.start.line - 1, deleteCount: op.end.line - op.start.line + 1, insert: op.payload.length ? op.payload : [""] , order });
    }
  });

  edits.sort((a, b) => b.start - a.start || b.order - a.order);
  const out = [...original];
  for (const edit of edits) out.splice(edit.start, edit.deleteCount, ...edit.insert);
  return out;
}

function validateOp(lines: string[], op: Op) {
  const anchors: Anchor[] = [];
  if (op.kind === "insertAfter" || op.kind === "insertBefore") {
    if (typeof op.target === "object") anchors.push(op.target);
  } else {
    anchors.push(op.start, op.end);
    if (op.start.line > op.end.line) throw new Error(`Bad range: start ${op.start.line} > end ${op.end.line}.`);
  }
  for (const anchor of anchors) {
    const line = lines[anchor.line - 1];
    if (line === undefined) throw new Error(`Anchor ${anchor.line}${anchor.hash} out of range (${lines.length} lines).`);
    const actual = computeLineHash(line);
    if (actual !== anchor.hash) {
      throw new Error(`Stale or fabricated anchor ${anchor.line}${anchor.hash}: current hash is ${anchor.line}${actual}. Re-run hash_read.`);
    }
  }
}

function compactDiff(before: string[], after: string[]): string {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length - 1;
  let endAfter = after.length - 1;
  while (endBefore >= start && endAfter >= start && before[endBefore] === after[endAfter]) {
    endBefore--;
    endAfter--;
  }
  if (start > endBefore && start > endAfter) return "No changes.";
  const ctxStart = Math.max(0, start - 2);
  const ctxEndBefore = Math.min(before.length - 1, endBefore + 2);
  const ctxEndAfter = Math.min(after.length - 1, endAfter + 2);
  const out: string[] = [];
  out.push(`Changed near line ${start + 1}`);
  out.push("--- before");
  for (let i = ctxStart; i <= ctxEndBefore; i++) out.push(`${i + 1}: ${before[i] ?? ""}`);
  out.push("+++ after");
  for (let i = ctxStart; i <= ctxEndAfter; i++) out.push(`${i + 1}: ${after[i] ?? ""}`);
  return out.join("\n");
}

function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function rejectBinary(buffer: Buffer, filePath: string) {
  if (buffer.includes(0)) throw new Error(`Binary file rejected: ${filePath}`);
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
