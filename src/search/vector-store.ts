import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface VectorStore {
  load(): Promise<Map<string, Float32Array>>;
  save(vectors: Map<string, Float32Array>, dirty: Set<string>): Promise<void>;
}

// Sixteen shards bound the cost of a small edit. No paths, prompts or note text on disk.
// Each starts with a checksum of the dimension and fixed-width (content hash, vector) records.
const checksum = (data: Buffer) => createHash('sha256').update(data).digest();

export class FileVectors implements VectorStore {
  constructor(private readonly dir: string) {}

  private async check() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const st = await lstat(this.dir);
    if (!st.isDirectory() || (await realpath(this.dir)) !== this.dir ||
        (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) throw new Error('Unsafe cache directory');
  }

  private path(shard: string) {
    return join(this.dir, 'vectors-' + shard + '.bin');
  }

  async load() {
    await this.check();
    const vectors = new Map<string, Float32Array>();
    for (const shard of '0123456789abcdef') {
      const file = this.path(shard);
      const st = await lstat(file).catch(() => null);
      if (!st) continue;
      if (!st.isFile() || (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077)))) continue;
      const bytes = await readFile(file);
      if (bytes.length < 36 || !checksum(bytes.subarray(32)).equals(bytes.subarray(0, 32))) continue;
      const dims = bytes.readUInt32LE(32);
      const width = 32 + dims * 4;
      if (!dims || dims > 65536 || (bytes.length - 36) % width) continue;
      for (let i = 36; i < bytes.length; i += width) {
        const key = bytes.toString('hex', i, i + 32);
        const vector = new Float32Array(bytes.buffer, bytes.byteOffset + i + 32, dims);
        if (key[0] === shard && Math.abs(Math.hypot(...vector) - 1) < 1e-4) vectors.set(key, vector);
      }
    }
    return vectors;
  }

  async save(vectors: Map<string, Float32Array>, dirty: Set<string>) {
    if (!dirty.size) return;
    await this.check();
    for (const shard of new Set([...dirty].map((key) => key[0]!))) {
      const file = this.path(shard);
      const entries = [...vectors].filter(([key]) => key[0] === shard);
      if (!entries.length) {
        await rm(file, { force: true });
        continue;
      }
      const dims = entries[0]![1].length;
      const data = Buffer.alloc(36 + entries.length * (32 + dims * 4));
      data.writeUInt32LE(dims, 32);
      let offset = 36;
      for (const [key, vector] of entries) {
        data.write(key, offset, 32, 'hex');
        offset += 32;
        data.set(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), offset);
        offset += vector.byteLength;
      }
      data.set(checksum(data.subarray(32)));
      const temp = file + '.' + randomUUID();
      try {
        await writeFile(temp, data, { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    }
  }
}
