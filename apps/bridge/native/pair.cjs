// The launcher supplies four fixed arguments. Chromium supplies only the caller origin.
const fs = require("node:fs");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { connect } = require("node:net");
const { endianness } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const args = process.argv.slice(2);
const [expectedOrigin, socketPath, bridgeEntry, lockPath, callerOrigin] = args;
if (args.length !== 5 || callerOrigin !== expectedOrigin) process.exit(1);

async function connectIfRunning(timeoutMs) {
  const socket = connect(socketPath);
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error("Pairing timed out")));
  try {
    await once(socket, "connect");
    socket.setTimeout(3000);
    socket.on("error", () => process.exit(1));
    return socket;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") return null;
    throw error;
  }
}

function acquireLock(retryStale = true) {
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!retryStale) return false;
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs <= 15_000) return false;
      fs.unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return acquireLock(false);
  }
  try {
    fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

async function pair() {
  let socket = await connectIfRunning(1500);
  if (socket) return socket;
  if (!bridgeEntry) throw new Error("Bridge is offline");

  const ownsLock = acquireLock();
  try {
    if (ownsLock) {
      // Another host may have finished starting the Bridge since our first connection.
      socket = await connectIfRunning(1500);
      if (socket) return socket;
      const child = spawn(process.execPath, [bridgeEntry], {
        detached: true, stdio: "ignore",
        env: { ...process.env, ISSUE_ADVISOR_IDLE_EXIT_MS: process.env.ISSUE_ADVISOR_IDLE_EXIT_MS || "1800000" },
      });
      await once(child, "spawn");
      child.unref();
    }
    const waitMs = Number(process.env.ISSUE_ADVISOR_PAIR_WAIT_MS);
    const deadline = Date.now() + (Number.isSafeInteger(waitMs) && waitMs > 0 ? waitMs : 8000);
    while (Date.now() < deadline) {
      socket = await connectIfRunning(Math.min(1500, Math.max(1, deadline - Date.now())));
      if (socket) return socket;
      await delay(Math.min(100, Math.max(0, deadline - Date.now())));
    }
    throw new Error("Bridge did not start");
  } finally {
    if (ownsLock) {
      try {
        if (fs.readFileSync(lockPath, "utf8").startsWith(process.pid + ":")) fs.unlinkSync(lockPath);
      } catch { /* May have been removed during recovery. */ }
    }
  }
}

const littleEndian = endianness() === "LE";
let input = Buffer.alloc(0);
process.stdin.once("end", () => process.exit(1));
process.stdin.on("data", (chunk) => {
  if (input.length + chunk.length > 132) process.exit(1);
  input = Buffer.concat([input, chunk]);
  if (input.length < 4) return;
  const size = littleEndian ? input.readUInt32LE() : input.readUInt32BE();
  if (!size || size > 128 || input.length > size + 4) process.exit(1);
  if (input.length < size + 4) return;
  try {
    if (JSON.parse(input.subarray(4).toString())?.type !== "pair") process.exit(1);
  } catch {
    process.exit(1);
  }
  process.stdin.destroy();
  pair().then(socket => socket.pipe(process.stdout)).catch(() => process.exit(1));
});
