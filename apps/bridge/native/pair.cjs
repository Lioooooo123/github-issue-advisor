// Chromium passes the calling extension origin as the first native host argument.
const { connect } = require("node:net");
const { endianness } = require("node:os");
const [expectedOrigin, socketPath, callerOrigin] = process.argv.slice(2);
if (callerOrigin !== expectedOrigin) process.exit(1);

const littleEndian = endianness() === "LE";
let input = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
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
  const socket = connect(socketPath);
  socket.setTimeout(3000, () => socket.destroy(new Error("Pairing timed out")));
  socket.on("error", () => process.exit(1));
  socket.pipe(process.stdout);
});
