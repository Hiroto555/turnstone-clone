import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexProvider } from '@turnstone/providers';

type Start = { codexHome: string; executable: string; point: string };

process.once('message', async ({ codexHome, executable, point }: Start) => {
  if (point === 'before-commit') {
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'COMMIT') {
        const owner = this.prepare('SELECT pid FROM owner').get();
        writeFileSync(join(codexHome, 'gate'), String(owner?.pid));
        process.send!(point);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      return exec.call(this, sql);
    };
  }
  const provider = new CodexProvider({ codexHome, executable, openExternal: async () => {} });
  const status = provider.status();
  while (!existsSync(join(codexHome, 'parked'))) await delay(5);
  process.send!(point);
  await status;
  throw new Error('Expected caller SIGKILL');
});
