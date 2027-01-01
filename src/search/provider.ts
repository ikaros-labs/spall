import type { EmbeddingConfig } from '../config.js';

/** One request at a time. Backfill awaits each passage before submitting the next,
 * so a question waits behind at most one background request. Time includes queuing. */
export class Provider {
  private tail = Promise.resolve();
  private pending = 0;
  private readonly stop = new AbortController();

  constructor(private readonly config: EmbeddingConfig) {}

  close() {
    this.stop.abort();
  }

  embed(input: string, question: boolean, allowed: () => boolean): Promise<Float32Array | null> {
    if (this.pending >= 8 || this.stop.signal.aborted) return Promise.resolve(null);
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(question ? 3000 : 15000)]);
    this.pending++;
    return new Promise((resolve) => {
      const cancel = () => resolve(null);
      signal.addEventListener('abort', cancel, { once: true });
      this.tail = this.tail.then(async () => {
        if (signal.aborted || !allowed()) return cancel();
        resolve(await this.request(input, signal));
      }).catch(cancel).finally(() => {
        this.pending--;
        signal.removeEventListener('abort', cancel);
      });
    });
  }

  private async request(input: string, signal: AbortSignal) {
    const { url, api_key_env, model, dimensions } = this.config;
    const key = api_key_env && process.env[api_key_env];
    if (api_key_env && !key) return null;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({ model, dimensions, input: [input] }),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > 4 * 1024 * 1024) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const { data } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const v = data?.[0]?.embedding;
    if (!Array.isArray(data) || data.length !== 1 || (data[0]?.index ?? 0) !== 0 ||
        !Array.isArray(v) || !v.length || v.length > 65536 ||
        (dimensions && v.length !== dimensions) || !v.every(Number.isFinite)) return null;
    const norm = Math.hypot(...v);
    return norm && Number.isFinite(norm) ? Float32Array.from(v, (x) => x / norm) : null;
  }
}
