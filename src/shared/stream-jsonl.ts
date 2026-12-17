import fs from 'node:fs';

const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024; // skip absurd >16 MB single lines (e.g. raw base64 dumps)

/**
 * Synchronously iterate over lines of an arbitrarily large JSONL file without
 * loading the whole file into a single V8 string (avoids ERR_STRING_TOO_LONG
 * on >512 MB Claude Code / Antigravity transcripts).
 */
export function forEachJsonlLine(
  filePath: string,
  onLine: (line: string) => void,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): void {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  let carryParts: Buffer[] = [];
  let carryBytes = 0;
  let skippingOversized = false;

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, CHUNK_SIZE, null);
      if (bytesRead === 0) break;

      let lineStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0x0a) {
          // Found newline
          if (!skippingOversized) {
            const slice = buf.subarray(lineStart, i);
            if (carryBytes + slice.length <= maxLineBytes) {
              const lineBuf =
                carryParts.length === 0 ? slice : Buffer.concat([...carryParts, slice]);
              const text = lineBuf.toString('utf8').trim();
              if (text) onLine(text);
            }
          }
          carryParts = [];
          carryBytes = 0;
          skippingOversized = false;
          lineStart = i + 1;
        }
      }

      if (lineStart < bytesRead) {
        const remLen = bytesRead - lineStart;
        if (!skippingOversized) {
          if (carryBytes + remLen > maxLineBytes) {
            carryParts = [];
            carryBytes = 0;
            skippingOversized = true;
          } else {
            // Must copy because `buf` is reused on the next readSync
            carryParts.push(Buffer.from(buf.subarray(lineStart, bytesRead)));
            carryBytes += remLen;
          }
        }
      }
    }

    if (!skippingOversized && carryBytes > 0) {
      const text = Buffer.concat(carryParts).toString('utf8').trim();
      if (text) onLine(text);
    }
  } finally {
    fs.closeSync(fd);
  }
}
