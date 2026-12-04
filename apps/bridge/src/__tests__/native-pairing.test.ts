import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir, endianness } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FIXED_EXTENSION_ID, NATIVE_PAIRING_HOST } from "@issue-advisor/shared";
import { registerNativePairing } from "../native-pairing.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
it("registers an extension-only host and returns a framed pairing response", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "advisor-pair-"));
  dirs.push(home);
  const stop = await registerNativePairing(home, 5432, "x".repeat(64), [home]);
  const manifest = JSON.parse(await readFile(path.join(home, NATIVE_PAIRING_HOST + ".json"), "utf8"));
  const origin = "chrome-extension://" + FIXED_EXTENSION_ID + "/";
  expect(manifest.allowed_origins).toEqual([origin]);
  const pair = (caller: string) => new Promise<Buffer>((resolve, reject) => {
    const child = execFile(manifest.path, [caller], { encoding: "buffer", timeout: 3000 },
      (err, out) => err ? reject(err) : resolve(out));
    const msg = Buffer.from(JSON.stringify({ type: "pair" }));
    const header = Buffer.alloc(4);
    if (endianness() === "LE") header.writeUInt32LE(msg.length); else header.writeUInt32BE(msg.length);
    child.stdin!.write(Buffer.concat([header, msg]));
  });
  const frame = await pair(origin);
  expect(endianness() === "LE" ? frame.readUInt32LE() : frame.readUInt32BE()).toBe(frame.length - 4);
  expect(JSON.parse(frame.subarray(4).toString())).toEqual({ port: 5432, token: "x".repeat(64) });
  await expect(pair("chrome-extension://unknown/")).rejects.toThrow();
  await stop();
  await expect(pair(origin)).rejects.toThrow();
});
