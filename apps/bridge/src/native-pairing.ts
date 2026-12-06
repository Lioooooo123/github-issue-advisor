import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { FIXED_EXTENSION_ID, NATIVE_PAIRING_HOST } from "@issue-advisor/shared";

function browserHostDirectories(): string[] {
  if (process.platform === "darwin") {
    const root = path.join(os.homedir(), "Library", "Application Support");
    return ["Google/Chrome", "Chromium"].map(browser => path.join(root, browser, "NativeMessagingHosts"));
  }
  if (process.platform === "linux") {
    const root = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    return ["google-chrome", "chromium"].map(browser => path.join(root, browser, "NativeMessagingHosts"));
  }
  return [];
}

async function replaceFile(target: string, contents: string, mode: number) {
  const temp = target + "." + process.pid + ".tmp";
  await writeFile(temp, contents, { mode });
  await rename(temp, target);
}

export function resolveBuiltBridgeEntry(): string {
  return fileURLToPath(new URL("../dist/index.js", import.meta.url));
}

interface HostOptions {
  autoStartEntry?: string;
  pathEnv?: string;
}

function shellQuote(arg: string) {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

export async function installNativePairingHost({
  home, port, directories = browserHostDirectories(), autoStartEntry, pathEnv = process.env.PATH,
}: HostOptions & { home: string; port: number; directories?: string[] }) {
  const origin = `chrome-extension://${FIXED_EXTENSION_ID}/`;
  const dir = path.resolve(home, "native");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const script = path.join(dir, "pair.cjs");
  const launcherPath = path.join(dir, "launch");
  await replaceFile(script, await readFile(new URL("../native/pair.cjs", import.meta.url), "utf8"), 0o600);
  const socketPath = path.join(dir, `pair-${port}.sock`);
  const lockPath = path.join(dir, `pair-${port}.lock`);
  const args = [process.execPath, script, origin, socketPath, autoStartEntry ?? "", lockPath];
  const launcher = ["#!/bin/sh", ...(pathEnv ? [`export PATH=${shellQuote(pathEnv)}`] : []),
    `export ISSUE_ADVISOR_HOME=${shellQuote(path.resolve(home))}`,
    ...(process.env.ISSUE_ADVISOR_PORT ? [`export ISSUE_ADVISOR_PORT=${shellQuote(String(port))}`] : []),
    `exec ${args.map(shellQuote).join(" ")} "$@"`, ""].join("\n");
  await replaceFile(launcherPath, launcher, 0o700);
  const manifest = JSON.stringify({ name: NATIVE_PAIRING_HOST, description: "Issue Advisor local pairing",
    path: launcherPath, type: "stdio", allowed_origins: [origin] });
  const manifestPaths = await Promise.all(directories.map(async directory => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, NATIVE_PAIRING_HOST + ".json");
    await replaceFile(file, manifest, 0o600);
    return file;
  }));
  return { socketPath, launcherPath, manifestPaths };
}

export async function registerNativePairing(
  home: string, port: number, token: string, directories = browserHostDirectories(), options?: HostOptions,
) {
  if (!directories.length) return async () => {};
  const { socketPath } = await installNativePairingHost({ home, port, directories, ...options });
  const body = Buffer.from(JSON.stringify({ port, token }));
  const header = Buffer.alloc(4);
  if (os.endianness() === "LE") header.writeUInt32LE(body.length); else header.writeUInt32BE(body.length);
  const frame = Buffer.concat([header, body]);
  const server = createServer(socket => {
    socket.on("error", () => socket.destroy());
    socket.end(frame);
  });
  // The Bridge already owns this TCP port. Remove the socket left by a previous crash.
  await rm(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return () => new Promise<void>(resolve => server.close(() => resolve()));
}
