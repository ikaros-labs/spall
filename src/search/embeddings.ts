import { createHash } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { readable, type EmbeddingConfig } from '../config.js';
import type { Services } from '../http/context.js';
import { isPrefix, join, matchKeys } from '../paths.js';
import { entryName, type Entry } from '../vault-index.js';
import type { Hit, Scope } from './index.js';
import { fuse, passages, similarity, type Neighbour, type Passage } from './passages.js';
import { Provider } from './provider.js';
import { FileVectors, type VectorStore } from './vector-store.js';

type Part = Passage & { key: string };
type Note = { rev: string; parts: Part[] };
const input = (e: Entry, p: Passage) => (entryName(e) + '\n\n' + p.text).trim();

/** A single content cache for the server. Membership in it never grants access. */
export class Embeddings {
  private readonly provider: Provider;
  private readonly excluded: string[][];
  private notes = new Map<string, Note>();
  private vectors = new Map<string, Float32Array>();
  private dirty = new Set<string>();
  private loaded = false;
  private closed = false;
  private again = false;
  private running?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private retry = 1000;
  private failed = new Set<string>();

  constructor(
    readonly options: EmbeddingConfig,
    private readonly s: Services,
    private readonly log: FastifyBaseLogger,
    private readonly store: VectorStore = new FileVectors(options.cache),
  ) {
    this.provider = new Provider(options);
    this.excluded = options.exclude.map(matchKeys);
  }

  private skip(e: Entry) {
    return this.excluded.some((p) => isPrefix(p, matchKeys(e.segs)) || (e.real && isPrefix(p, matchKeys(e.real))));
  }

  private allowed(e: Entry) {
    if (this.closed || this.s.index.get(e.path) !== e || this.skip(e)) return false;
    for (const a of this.s.config().accounts.values()) if (readable(a, e)) return true;
    return false;
  }

  /** Collapse watcher bursts. Only the background loop mutates disk and the maps. */
  schedule(delay = 100) {
    if (this.closed) return;
    if (this.running) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.running = this.index().catch(() => {
        this.log.warn('Embeddings unavailable, retrying');
        return false;
      }).then((complete) => {
        this.running = undefined;
        if (this.again || !complete) this.schedule(this.again ? 0 : this.retry);
        this.retry = complete ? 1000 : Math.min(this.retry * 2, 60000);
        this.again = false;
      });
    }, delay).unref();
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.provider.close();
    await this.running;
  }

  private async flush() {
    try {
      await this.store.save(this.vectors, this.dirty);
      this.dirty.clear();
    } catch {
      this.log.warn('Cannot write embedding cache, using memory');
    }
  }

  private async index() {
    if (!this.loaded) {
      this.vectors = await this.store.load().catch(() => {
        this.log.warn('Cannot read embedding cache, starting empty');
        return new Map<string, Float32Array>();
      });
      this.loaded = true;
    }
    await this.s.search.sync();
    if (this.closed) return true;
    const { model, dimensions, url } = this.options;
    const next = new Map<string, Note>();
    const live = new Set<string>();
    const todo: Entry[] = [];
    let width = dimensions;
    let complete = true;
    for (const e of this.s.index.notes()) {
      if (!this.allowed(e)) continue;
      const body = this.s.search.body(e);
      if (body === undefined) {
        // A read raced a file change. Request one fresh snapshot without
        // spinning on persistent I/O errors or waiting for the next edit.
        if (!this.failed.has(e.path)) {
          this.failed.add(e.path);
          void this.s.index.refresh(e.path).catch(() => this.log.warn('Cannot refresh embedding input'));
        }
        complete = false;
        continue;
      }
      let note = this.notes.get(e.path);
      if (!note || note.rev !== e.rev) {
        const parts = passages(body).map((part) => {
          const key = createHash('sha256').update(JSON.stringify([1, url, model, dimensions, input(e, part)])).digest('hex');
          return { ...part, key };
        });
        note = { rev: e.rev!, parts };
      }
      next.set(e.path, note);
      for (const p of note.parts) {
        live.add(p.key);
        const v = this.vectors.get(p.key);
        width ??= v?.length;
        if (v && v.length !== width) this.vectors.delete(p.key);
      }
      if (note.parts.some((p) => !this.vectors.has(p.key))) todo.push(e);
    }
    this.notes = next;
    for (const path of this.failed) if (!this.s.index.get(path)) this.failed.delete(path);
    for (const key of this.vectors.keys()) if (!live.has(key)) {
      this.vectors.delete(key);
      this.dirty.add(key);
    }
    // A few permanently bad inputs must not strand everything behind them.
    todo.sort((a, b) => Number(this.failed.has(a.path)) - Number(this.failed.has(b.path)));
    if (todo.length) this.log.info('Embedding readable notes');
    let failures = 0, added = 0;
    for (const e of todo) {
      if (this.closed || this.again || failures >= 3) break;
      for (const p of next.get(e.path)!.parts) {
        if (this.vectors.has(p.key)) continue;
        const target = await this.s.vault.resolve(e.segs).catch(() => null);
        if (!target || join(target) !== join(e.real ?? e.segs) || !this.allowed(e)) {
          complete = false;
          break;
        }
        const v = await this.provider.embed(input(e, p), false, () => this.allowed(e));
        if (!this.allowed(e)) break;
        width ??= v?.length;
        if (!v || v.length !== width) {
          complete = false;
          failures++;
          this.failed.add(e.path);
          break;
        }
        this.failed.delete(e.path);
        failures = 0;
        this.vectors.set(p.key, v);
        this.dirty.add(p.key);
        if (++added % 128 === 0) {
          await this.flush();
          this.log.info('Embedded another 128 passages');
        }
        if (this.again) break;
      }
    }
    await this.flush();
    if (todo.length && !this.again && !this.closed) {
      if (complete) this.log.info('Embedding index ready');
      else this.log.warn('Embedding index incomplete, retrying');
    }
    return complete;
  }

  private parts(e: Entry) {
    const n = this.notes.get(e.path);
    return n && n.rev === e.rev && n.parts.every((p) => this.vectors.has(p.key)) ? n.parts : null;
  }

  question(q: string, scope: Scope, allowed: () => boolean) {
    for (const e of this.s.search.entries(scope)) {
      if (!this.skip(e) && this.parts(e)) {
        return this.provider.embed((this.options.query_prefix ?? '') + q, true, allowed);
      }
    }
    return null;
  }

  /** The caller supplies the very same visible pool used for BM25. No global top-k. */
  rank(entries: Entry[], words: Hit[], query: Float32Array | null) {
    const neighbours: Neighbour[] = [];
    let partial = false;
    for (const entry of entries) {
      if (this.skip(entry)) continue;
      const parts = this.parts(entry);
      if (!query || !parts || this.s.search.body(entry) === undefined) {
        partial = true;
        continue;
      }
      let best: Neighbour | undefined;
      for (const passage of parts) {
        const v = this.vectors.get(passage.key)!;
        if (query.length !== v.length) {
          partial = true;
          best = undefined;
          break;
        }
        const cosine = similarity(query, v);
        if (!best || cosine > best.cosine) best = { entry, passage, cosine };
      }
      if (best) neighbours.push(best);
    }
    const mode = neighbours.length ? 'hybrid' : 'keyword';
    const hits = neighbours.length ? fuse(words, neighbours, this.options.weak_below)
      : words.map((h) => ({ ...h, match: 'keyword' as const }));
    const hints = [];
    if (partial) hints.push(mode === 'keyword' ? 'Only word search was available.' : 'Some notes were searched by words only.');
    if (hits.length && !words.length && hits.every((h) => h.weak)) hints.push('All matches are weak. There may be no such note.');
    const hint = hints.join(' ');
    return { hits, mode, partial, hint };
  }
}
