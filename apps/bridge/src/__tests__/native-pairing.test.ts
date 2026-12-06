import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir, endianness } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { FIXED_EXTENSION_ID, NATIVE_PAIRING_HOST } from "@issue-advisor/shared";
import { installNativePairingHost, registerNativePairing } from "../native-pairing.js";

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

const origin = `chrome-extension://${FIXED_EXTENSION_ID}/`;
function invokeHost(launcher: string, caller = origin, message = { type: "pair" }) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(launcher, [caller], { encoding: "buffer", timeout: 4000,
      env: { ...process.env, PATH: "/usr/bin", ISSUE_ADVISOR_PAIR_WAIT_MS: "2000", ISSUE_ADVISOR_IDLE_EXIT_MS: "" } },
      (error, out) => error ? reject(error) : resolve(out));
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    if (endianness() === "LE") header.writeUInt32LE(body.length); else header.writeUInt32BE(body.length);
    child.stdin!.end(Buffer.concat([header, body]));
  });
}

it.each([1, 3])("starts one Bridge for %i simultaneous cold pairs", async count => {
  const home = await mkdtemp(path.join(tmpdir(), "ia-pair-"));
  dirs.push(home);
  const entry = path.join(home, "mock bridge.cjs");
  const starts = path.join(home, "starts");
  const pathEnv = "/usr/bin:/example/path with '$dollars";
  const { launcherPath, socketPath } = await installNativePairingHost({
    home, port: 5432, directories: [home], autoStartEntry: entry, pathEnv,
  });
  const expected = { port: 5432, token: "t".repeat(64) };
  const body = Buffer.from(JSON.stringify(expected));
  const header = Buffer.alloc(4);
  if (endianness() === "LE") header.writeUInt32LE(body.length); else header.writeUInt32BE(body.length);
  const frame = Buffer.concat([header, body]);
  await writeFile(entry, `
    const fs = require('node:fs');
    const net = require('node:net');
    fs.appendFileSync(${JSON.stringify(starts)}, JSON.stringify([process.env.PATH, process.env.ISSUE_ADVISOR_IDLE_EXIT_MS]) + '\\n');
    let clients = 0;
    const server = net.createServer(socket => {
      socket.end(Buffer.from('${frame.toString("base64")}', 'base64'));
      if (++clients === ${count}) server.close();
    });
    setTimeout(() => server.listen(${JSON.stringify(socketPath)}), 150);
    setTimeout(() => process.exit(1), 3000).unref();
  `);
  await expect(invokeHost(launcherPath, "chrome-extension://unknown/")).rejects.toThrow();
  await expect(invokeHost(launcherPath, origin, { type: "other" })).rejects.toThrow();
  await expect(stat(starts)).rejects.toMatchObject({ code: "ENOENT" });
  if (count === 1) {
    const stale = path.join(home, "native", "pair-5432.lock");
    await writeFile(stale, "0:0\n");
    await utimes(stale, new Date(0), new Date(0));
  }
  const responses = await Promise.all(Array.from({ length: count }, () => invokeHost(launcherPath)));
  for (const response of responses) expect(response).toEqual(frame);
  expect(await readFile(starts, "utf8")).toBe(JSON.stringify([pathEnv, "1800000"]) + "\n");
  await expect(stat(path.join(home, "native", "pair-5432.lock"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("installs a private launcher and manifests without opening a socket", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ia-install-"));
  dirs.push(home);
  const { launcherPath, manifestPaths, socketPath } = await installNativePairingHost({
    home, port: 5432, directories: [home], pathEnv: "/usr/bin:/a'b",
  });
  const mode = async (file: string) => (await stat(file)).mode & 0o777;
  expect(await mode(launcherPath)).toBe(0o700);
  expect(await mode(path.join(home, "native", "pair.cjs"))).toBe(0o600);
  expect(manifestPaths).toEqual([path.join(home, NATIVE_PAIRING_HOST + ".json")]);
  expect(await mode(manifestPaths[0]!)).toBe(0o600);
  expect(await readFile(launcherPath, "utf8")).toContain("export PATH='/usr/bin:/a'\\''b'");
  await expect(stat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
});
