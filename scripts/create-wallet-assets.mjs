import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buffer) {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  typeBuffer.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 8 + data.length);
  return output;
}

function png(size, pixels) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    pixels.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function asset(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const pine = [20, 37, 31, 255];
  const brass = [215, 181, 109, 255];
  const paper = [244, 239, 226, 255];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const offset = (y * size + x) * 4;
      let color = pine;
      const inset = Math.floor(size * 0.12);
      if (x > inset && x < size - inset && y > inset && y < size - inset && (x === inset + 1 || y === inset + 1 || x === size - inset - 2 || y === size - inset - 2)) color = brass;
      if (x > inset * 2 && x < size - inset * 2 && y > inset * 2 && y < size - inset * 2 && (x + y) % Math.max(2, Math.floor(size / 8)) === 0) color = paper;
      for (let channel = 0; channel < 4; channel += 1) pixels[offset + channel] = color[channel];
    }
  }
  return png(size, pixels);
}

const outputDir = path.resolve('public', 'wallet');
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(path.join(outputDir, 'icon.png'), asset(64));
fs.writeFileSync(path.join(outputDir, 'logo.png'), asset(64));
