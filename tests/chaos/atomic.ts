import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export type Phase = 'written' | 'synced' | 'published' | 'durable';

export type Write = (fd: number, bytes: Buffer, offset: number, length: number) => number;
export function publish(
  path: string, text: string, checkpoint?: (phase: Phase) => void, write: Write = writeSync,
) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(tmp, 'wx');
  try {
    try {
      const bytes = Buffer.from(text);
      for (let offset = 0; offset < bytes.length;) {
        const written = write(fd, bytes, offset, bytes.length - offset);
        if (!written) throw new Error('Short write stalled');
        offset += written;
      }
      checkpoint?.('written');
      fsyncSync(fd);
      checkpoint?.('synced');
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    checkpoint?.('published');
    const parent = openSync(dirname(path), 'r');
    try {
      fsyncSync(parent);
      checkpoint?.('durable');
    } finally {
      closeSync(parent);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once('message', ({ path, text, point }) => {
    publish(path, text, phase => {
      if (phase === point) {
        process.send!(phase);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    });
  });
}
