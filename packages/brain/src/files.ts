import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync,
} from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { BrainScopeSchema, type BrainScope } from '@turnstone/shared';

function checkDirectory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) {
    throw new Error('Unsafe Brain directory');
  }
}

export function profileRoot(profileDir: string) {
  const path = resolve(profileDir);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid Brain profile');
  return realpathSync.native(path);
}

function subdirectory(parent: string, name: string) {
  const path = join(parent, name);
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    mkdirSync(path, { mode: 0o700 });
    if (process.platform !== 'win32') {
      const fd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  }
  checkDirectory(path);
  return path;
}

export function scopeFile(root: string, input: BrainScope, botId?: string) {
  const scope = BrainScopeSchema.parse(input);
  if (scope.kind === 'bot' && botId !== undefined && scope.botId !== botId) {
    throw new Error('Private Brain scope denied');
  }
  checkDirectory(root);
  const brain = subdirectory(root, 'brain');
  const dir = scope.kind === 'shared' ? brain : subdirectory(brain, 'bots');
  const name = scope.kind === 'shared' ? 'shared.md' : scope.botId + '.md';
  return {
    scope, dir, name, path: join(dir, name),
    state: join(dir, '.' + name + '.state.json'),
    previous: join(dir, '.' + name + '.previous'),
  };
}
export type ScopeFile = ReturnType<typeof scopeFile>;

export function checkFile(path: string) {
  checkDirectory(dirname(path));
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || realpathSync.native(path) !== path)) {
    throw new Error('Unsafe Brain file');
  }
  return stat;
}

export async function readText(path: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!checkFile(path)) return null;
    const file = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    if (!file) continue;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) continue;
      const data = await file.readFile();
      const current = checkFile(path);
      if (current && stat.ino === current.ino && stat.dev === current.dev &&
          stat.ctimeMs === current.ctimeMs && data.length === current.size) {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      }
    } finally {
      await file.close();
    }
  }
  throw new Error('Brain file changed during read');
}

async function writeAll(file: FileHandle, bytes: Buffer) {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset);
    if (bytesWritten <= 0) throw new Error('Brain write made no progress');
    offset += bytesWritten;
  }
}

function tempPrefix(path: string) {
  return '.turnstone-' + basename(path) + '.';
}

function isTempFor(path: string, name: string) {
  const prefix = tempPrefix(path);
  const suffix = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
  return name.startsWith(prefix) && suffix.test(name.slice(prefix.length));
}

export type StagedFile = { name: string; dev: number; ino: number; ctimeMs: number; size: number };

// A successful rename consumes this exact directory entry. A different temp
// (even a replacement at the same name) cannot prove non-publication.
export function stillStaged(path: string, staged?: StagedFile) {
  if (!staged || typeof staged.name !== 'string' || !isTempFor(path, staged.name)) return false;
  const stat = checkFile(join(dirname(path), staged.name));
  return !!stat && stat.dev === staged.dev && stat.ino === staged.ino &&
    stat.ctimeMs === staged.ctimeMs && stat.size === staged.size;
}

// Run inside the scope queue, so no live write for these targets can be in flight.
export async function cleanupInterruptedWrites(file: ScopeFile) {
  const targets = [file.path, file.state, file.previous];
  checkDirectory(file.dir);
  for (const entry of await fs.readdir(file.dir, { withFileTypes: true })) {
    if (!entry.isFile() || !targets.some(target => isTempFor(target, entry.name))) {
      continue;
    }
    const path = join(file.dir, entry.name);
    if (checkFile(path)) await fs.unlink(path);
  }
}

export type PublicationPhase = 'written' | 'synced' | 'published' | 'durable';

export async function atomicWrite(path: string, text: string, beforeRename?: (file: StagedFile) => Promise<boolean>,
  observe?: (phase: PublicationPhase) => void, withdraw?: () => Promise<void>) {
  const dir = dirname(path);
  const temp = join(dir, tempPrefix(path) + randomUUID() + '.tmp');
  checkFile(path);
  const file = await fs.open(temp, 'wx', 0o600);
  let published = false;
  let staged: StagedFile | undefined;
  try {
    let original;
    try {
      await writeAll(file, Buffer.from(text));
      observe?.('written');
      await file.sync();
      observe?.('synced');
      original = await file.stat();
    } finally {
      await file.close();
    }
    const { dev, ino, ctimeMs } = original;
    staged = { name: basename(temp), dev, ino, ctimeMs, size: Buffer.byteLength(text) };
    if (beforeRename && !await beforeRename({ ...staged })) return false;
    if (!stillStaged(path, staged)) {
      throw new Error('Brain temporary file changed before publication');
    }
    checkFile(path);
    await fs.rename(temp, path);
    published = true;
    observe?.('published');
    if (process.platform !== 'win32') {
      const directory = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await directory.sync(); } finally { await directory.close(); }
      observe?.('durable');
    }
    return true;
  } finally {
    if (!published) {
      // A declined or failed rename can leave a journal intent. Withdraw it
      // only with proof, keeping that proof for recovery if withdrawal fails.
      if (withdraw && staged && stillStaged(path, staged)) await withdraw();
      checkDirectory(dir);
      if (!staged || stillStaged(path, staged)) await fs.rm(temp, { force: true });
    }
  }
}

// The profile has one Core writer. Share queues even across bot-bound views.
const queues = new Map<string, Promise<void>>();

export async function serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = path.toLowerCase();
  const previous = queues.get(key) ?? Promise.resolve();
  const result = previous.then(work);
  const tail = result.then(() => {}, () => {});
  queues.set(key, tail);
  try {
    return await result;
  } finally {
    if (queues.get(key) === tail) queues.delete(key);
  }
}
