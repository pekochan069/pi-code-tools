import { mkdtemp, readFile, writeFile, symlink, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashEdit, hashRead } from "./src/hashline";

const dir = await mkdtemp(join(tmpdir(), "pi-code-tools-"));
const file = join(dir, "a.txt");
await writeFile(file, "one\ntwo\nthree\n", "utf8");

const snapshots = new Map();
const read = await hashRead(dir, snapshots, "a.txt");
const anchor = read.text.split("\n").find((line) => line.includes("|two"))!.split("|")[0]!;
const result = await hashEdit(dir, snapshots, `@@ a.txt\n= ${anchor}..${anchor}\n>two2`);
if (!result.text.includes("Edited: a.txt")) throw new Error("missing edit summary");

const text = await readFile(file, "utf8");
if (text !== "one\ntwo2\nthree\n") throw new Error(`unexpected text: ${JSON.stringify(text)}`);

try {
  await hashEdit(dir, snapshots, "@@ a.txt\n= 1xx..1xx\n>bad");
  throw new Error("stale anchor accepted");
} catch (err: any) {
  if (!String(err.message).includes("Anchor 1xx was not visible") && !String(err.message).includes("Stale or fabricated anchor")) throw err;
}

try {
  await hashEdit(dir, new Map(), `@@ a.txt\n= ${anchor}..${anchor}\n>bad`);
  throw new Error("missing snapshot accepted");
} catch (err: any) {
  if (!String(err.message).includes("No hash_read snapshot")) throw err;
}

try {
  await hashRead(dir, snapshots, "../outside.txt");
  throw new Error("outside path accepted");
} catch (err: any) {
  if (!String(err.message).includes("outside workspace") && !String(err.message).includes("does not exist")) throw err;
}

const outsideDir = await mkdtemp(join(tmpdir(), "pi-code-tools-outside-"));
const outsideFile = join(outsideDir, "secret.txt");
await writeFile(outsideFile, "secret\n", "utf8");
await mkdir(join(dir, "links"));
await symlink(outsideFile, join(dir, "links", "secret.txt"));
try {
  await hashRead(dir, snapshots, "links/secret.txt");
  throw new Error("symlink escape accepted");
} catch (err: any) {
  if (!String(err.message).includes("outside workspace")) throw err;
}

console.log("hashline tests passed");
