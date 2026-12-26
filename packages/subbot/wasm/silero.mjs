// silero.mjs <file from whisper.cpp's converter> <out>: the voice detector as `vad.c` reads
// it, in 16-bit floats and without the table for its spectrum, which is calculated there.
import { readFileSync, writeFileSync } from 'node:fs';

const [from, to] = process.argv.slice(2);
const file = readFileSync(from);
const HEAD = 8 + file.readInt32LE(4) + 4 * 22;

/** The nearest 16-bit float. What is too small for one with a full fraction is nothing. */
function half(x) {
  const e = Math.floor(Math.log2(Math.abs(x)));
  if (e < -14) return 0;
  const m = Math.round((Math.abs(x) / 2 ** e) * 1024) - 1024;
  return (x < 0 ? 0x8000 : 0) | ((((e + 15) << 10) + m) & 0x7fff);
}

const out = [file.subarray(0, HEAD)];
for (let at = HEAD; at < file.length; ) {
  const [dims, length, type] = [0, 4, 8].map((i) => file.readInt32LE(at + i));
  let count = 1;
  for (let i = 0; i < dims; i++) count *= file.readInt32LE(at + 12 + 4 * i);
  const values = at + 12 + 4 * dims + length;
  const end = values + count * (type ? 2 : 4);
  const head = Buffer.from(file.subarray(at, values));
  const name = head.toString('latin1', values - at - length);
  if (!name.includes('stft')) {
    const small = Buffer.alloc(2 * count);
    for (let i = 0; i < count; i++)
      small.writeUInt16LE(
        type ? file.readUInt16LE(values + 2 * i) : half(file.readFloatLE(values + 4 * i)),
        2 * i,
      );
    head.writeInt32LE(1, 8);
    out.push(head, small);
  }
  at = end;
}
writeFileSync(to, Buffer.concat(out));
