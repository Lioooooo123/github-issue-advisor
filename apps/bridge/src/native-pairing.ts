import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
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

export async function registerNativePairing(home: string, port: number, token: string, directories = browserHostDirectories()) {
  if (!directories.length) return async () => {};
  const origin = `chrome-extension://${FIXED_EXTENSION_ID}/`;
  const dir = path.resolve(home, "native");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const script = path.join(dir, "pair.cjs");
  const launcher = path.join(dir, "launch");
  await replaceFile(script, await readFile(new URL("../native/pair.cjs", import.meta.url), "utf8"), 0o600);
  const socketPath = path.join(dir, `pair-${port}.sock`);
  const args = [process.execPath, script, origin, socketPath];
  const quotedArgs = args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  await replaceFile(launcher, `#!/bin/sh\nexec ${quotedArgs} "$@"\n`, 0o700);
  const manifest = JSON.stringify({ name: NATIVE_PAIRING_HOST, description: "Issue Advisor local pairing",
    path: launcher, type: "stdio", allowed_origins: [origin] });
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
  const stop = () => new Promise<void>(resolve => server.close(() => resolve()));
  try {
    await Promise.all(directories.map(async directory => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await replaceFile(path.join(directory, NATIVE_PAIRING_HOST + ".json"), manifest, 0o600);
    }));
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
