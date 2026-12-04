// Chromium passes the calling extension origin as the first native host argument.
const { readFileSync } = require("node:fs");
const { endianness } = require("node:os");
const [expectedOrigin, tokenPath, port, callerOrigin] = process.argv.slice(2);
if (callerOrigin !== expectedOrigin) process.exit(1);

const littleEndian = endianness() === "LE";
let input = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  if (input.length < 4) return;
  const size = littleEndian ? input.readUInt32LE() : input.readUInt32BE();
  if (!size || size > 128 || input.length > size + 4) process.exit(1);
  if (input.length < size + 4) return;
  if (JSON.parse(input.subarray(4).toString()).type !== "pair") process.exit(1);
  const token = readFileSync(tokenPath, "utf8").trim();
  const response = Buffer.from(JSON.stringify({ port: Number(port), token }));
  const length = Buffer.alloc(4);
  if (littleEndian) length.writeUInt32LE(response.length); else length.writeUInt32BE(response.length);
  process.stdin.destroy();
  process.stdout.end(Buffer.concat([length, response]));
});
