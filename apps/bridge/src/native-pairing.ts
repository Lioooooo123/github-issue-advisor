import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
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

export async function registerNativePairing(home: string, port: number, directories = browserHostDirectories()) {
  if (!directories.length) return;
  const origin = `chrome-extension://${FIXED_EXTENSION_ID}/`;
  const dir = path.resolve(home, "native");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const script = path.join(dir, "pair.cjs");
  const launcher = path.join(dir, "launch");
  await replaceFile(script, await readFile(new URL("../native/pair.cjs", import.meta.url), "utf8"), 0o600);
  const args = [process.execPath, script, origin, path.resolve(home, "token"), String(port)];
  const quotedArgs = args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ");
  await replaceFile(launcher, `#!/bin/sh\nexec ${quotedArgs} "$@"\n`, 0o700);
  const manifest = JSON.stringify({ name: NATIVE_PAIRING_HOST, description: "Issue Advisor local pairing",
    path: launcher, type: "stdio", allowed_origins: [origin] });
  await Promise.all(directories.map(async directory => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await replaceFile(path.join(directory, NATIVE_PAIRING_HOST + ".json"), manifest, 0o600);
  }));
}
