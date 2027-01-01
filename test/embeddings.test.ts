import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { clientMain } from '../src/cli/client.js';
import { loadConfig } from '../src/config.js';
import { passages } from '../src/search/passages.js';
import { eventually, setup, writeConfig, type TestEnv } from './helpers.js';
import { callTool, injectFetch, mcpClient } from './mcp-helpers.js';

const accounts = {
  reader: { root: 'Box', access: { '.': 'read', Hidden: 'none' } },
  owner: { root: 'Box', access: { '.': ['read', 'create', 'update', 'delete', 'purge'] } },
  drop: { access: { Elsewhere: 'append' } },
};
const embeddings = {
  url: 'https://provider.test/v1', model: 'test', cache: './vectors', dimensions: 2,
  weak_below: 0.45, query_prefix: 'question ', api_key_env: 'FAKE_VECTOR_KEY',
};
const vault = { exclude: ['Box/Excluded'], follow_symlinks: true, trash: 'Box/Trash' };
const options = { accounts, embeddings, vault };
let env: TestEnv;
let calls: string[];
let answer: (text: string, signal: AbortSignal) => Promise<Response>;
const vector = (embedding: unknown) => Response.json({ data: [{ index: 0, embedding }] });
const good = async (text: string) => vector(text.startsWith('question ') || text.includes('needle') ? [7, 0] : [0, 3]);
const question = 'find my missing concept';
const documents = () => calls.filter((t) => !t.startsWith('question '));
const req = (q = question, params: Record<string, string> = {}, who = 'reader') =>
  env.req(who, { method: 'GET', url: '/v1/search', query: { q, mode: 'hybrid', ...params } });
const search = async (...args: Parameters<typeof req>) => {
  const r = await req(...args);
  expect(r.statusCode).toBe(200);
  return r.json();
};
const write = (base: string, file: string, text: string) => {
  const path = join(base, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const prepare = (base: string) => {
  write(base, 'Box/Alpha.md', 'visible lantern');
  write(base, 'Box/Garden/Beta.md', 'visible watering');
};
const ready = () => eventually(async () => !(await search()).partial);
const restart = async () => {
  await env.app.close();
  env.app = await createApp(env.configs);
};

beforeEach(() => {
  calls = [];
  answer = good;
  vi.stubEnv('FAKE_VECTOR_KEY', 'provider-secret');
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body));
    calls.push(input[0]);
    return answer(input[0], init.signal!);
  }));
});

afterEach(async () => {
  await env?.cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('scoped passage search', () => {
  it('hidden perfect matches cannot displace visible ones, change scores, hints, coverage or cursors', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    const first = await search(question, { limit: '1' });
    expect(first).toMatchObject({
      total: 2, scope: { notes: 2, folder: '' }, partial: false, mode: 'hybrid',
      hint: expect.stringContaining('weak'), has_more: true,
      results: [{ path: 'Alpha.md', match: 'meaning', matched: [], weak: true, score: 90.909 }],
    });
    const second = await search(question, { cursor: first.next_cursor });
    const both = await search('lantern');
    expect(both.results[0]).toMatchObject({ match: 'both', score: 181.818 });
    expect(both.hint).toBeUndefined();
    const folder = await search(question, { folder: 'Garden' });
    expect(folder.results).toHaveLength(1);
    let release!: () => void;
    const pending = new Promise<void>((done) => { release = done; });
    answer = async (t) => {
      if (t.includes('Secret1\n')) await pending;
      return good(t);
    };
    for (let i = 0; i < 24; i++) write(env.vault, `Box/Hidden/Secret${i}.md`, 'needle lantern');
    await env.app.index.refresh('Box/Hidden');
    await eventually(() => documents().some((t) => t.includes('Secret1\n')));
    release();
    expect(await search(question, { limit: '1' })).toEqual(first);
    await eventually(async () => !(await search(question, {}, 'owner')).partial);
    expect((await search(question, {}, 'owner')).total).toBe(20);
    expect(await search(question, { limit: '1' })).toEqual(first);
    expect(await search(question, { cursor: first.next_cursor })).toEqual(second);
    expect(await search('lantern')).toEqual(both);
    expect(await search(question, { folder: 'Garden' })).toEqual(folder);
    expect((await req(question, { cursor: first.next_cursor, folder: 'Garden' })).statusCode).toBe(400);
  });

  it('never sends excluded or unreadable notes, even via aliases, and shares one cache across accounts', async () => {
    env = await setup({
      ...options, embeddings: { ...embeddings, exclude: ['Box/Journal'] },
      prepare(base) {
        prepare(base);
        for (const dir of ['Box/Excluded', 'Elsewhere', 'Box/Journal', 'Box/.dot', 'Box/Trash']) {
          write(base, dir + '/secret.md', 'needle forbidden');
        }
        symlinkSync(join(base, 'Elsewhere/secret.md'), join(base, 'Box/Link.md'));
        symlinkSync(join(base, 'Box/Journal/secret.md'), join(base, 'Box/Link2.md'));
      },
    });
    await ready();
    expect(documents().sort()).toEqual(['Alpha\n\nvisible lantern', 'Beta\n\nvisible watering']);
    expect((await search('forbidden', { folder: 'Journal' })).results).toEqual([
      expect.objectContaining({ path: 'Journal/secret.md', match: 'keyword' }),
    ]);
    expect((await req(question, { folder: 'Excluded' })).statusCode).toBe(404);
    expect((await req(question, {}, 'drop')).statusCode).toBe(404);
    expect(calls).not.toContain('needle forbidden');
    expect(fetch).toHaveBeenCalledWith('https://provider.test/v1/embeddings', expect.objectContaining({
      redirect: 'error', headers: { authorization: 'Bearer provider-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test', dimensions: 2, input: ['question ' + question] }),
    }));
  });

  it('rebinds access while a question is in flight, even if a subsequent provider setting is invalid', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    let release!: () => void;
    answer = () => new Promise((resolve) => { release = () => resolve(vector([1, 0])); });
    const inflight = req('lantern');
    await eventually(() => !!release);
    const narrowed = { ...accounts, reader: { root: 'Box', access: { Garden: 'read' } } };
    writeConfig(env.configPath, env.vault, { ...options, accounts: narrowed });
    expect(env.configs.reload()).toBe(true);
    release();
    const body = (await inflight).json();
    expect(body.scope.notes).toBe(1);
    expect(JSON.stringify(body)).not.toContain('Alpha');
    const invalid = { ...embeddings, url: 'invalid' };
    writeConfig(env.configPath, env.vault, { ...options, embeddings: invalid, accounts: { owner: accounts.owner } });
    expect(env.configs.reload()).toBe(true);
    expect((await req()).statusCode).toBe(401);
    expect((await req(question, {}, 'owner')).statusCode).toBe(400);
  });

  it('uses the last passage when it wins and keeps earlier headings and Unicode intact', async () => {
    const text = '# Long\n' + '🌻'.repeat(7810) + '\n## Last section\nneedle inside the cupboard';
    const parts = passages(text);
    expect(parts.length).toBeGreaterThan(6);
    expect(parts.every((p) => [...p.text].length <= 1200 && Buffer.from(p.text).toString() === p.text)).toBe(true);
    env = await setup({ ...options, prepare: (base) => write(base, 'Box/Long.md', text) });
    await ready();
    expect(documents().every((t) => t.startsWith('Long\n\n'))).toBe(true);
    expect((await search()).results[0]).toMatchObject({ path: 'Long.md', heading: 'Last section', snippet: 'needle inside the cupboard' });
  });
});

describe('lifecycle and fallback', () => {
  it('updates on edits and deletes, reuses vectors across moves and watches external changes', async () => {
    env = await setup({ ...options, prepare, watch: true });
    await ready();
    const put = await env.req('owner', {
      method: 'PUT', url: '/v1/notes/Alpha.md', headers: { 'content-type': 'text/markdown' }, payload: 'new needle',
    });
    expect(put.statusCode).toBe(200);
    expect((await search('lantern', { mode: 'keyword' })).total).toBe(0);
    await ready();
    expect((await search()).results[0]).toMatchObject({ snippet: 'new needle', path: 'Alpha.md' });
    const before = documents();
    const move = await env.req('owner', { method: 'POST', url: '/v1/notes/Alpha.md/move', payload: { destination: 'Garden/' } });
    expect(move.statusCode).toBe(200);
    await ready();
    expect((await search()).results[0].path).toBe('Garden/Alpha.md');
    expect(documents()).toEqual(before);
    await env.req('owner', { method: 'DELETE', url: '/v1/notes/Garden/Alpha.md?permanent=true' });
    expect((await search()).total).toBe(1);
    write(env.vault, 'Box/Garden/Beta.md', 'external needle');
    await eventually(() => documents().includes('Beta\n\nexternal needle'));
    expect((await search()).results[0].snippet).toBe('external needle');
  });

  it('keeps new revisions out of older in-flight jobs and puts questions before backfill', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    let release!: () => void;
    answer = async (t) => {
      if (t.includes('intermediate')) await new Promise<void>((done) => { release = done; });
      return good(t);
    };
    write(env.vault, 'Box/Alpha.md', 'intermediate needle');
    await env.app.index.refresh('Box/Alpha.md');
    await eventually(() => !!release);
    write(env.vault, 'Box/Alpha.md', 'final version');
    await env.app.index.refresh('Box/Alpha.md');
    expect((await search('final', { mode: 'keyword' })).results[0].snippet).toBe('final version');
    const pending = search('find my concept');
    await delay(20);
    release();
    const early = await pending;
    expect(early.partial).toBe(true);
    expect(JSON.stringify(early)).not.toContain('intermediate');
    await ready();
    expect(calls.indexOf('question find my concept')).toBeLessThan(calls.indexOf('Alpha\n\nfinal version'));
    expect((await search('final')).results[0].snippet).toBe('final version');
  });

  it('persists no plaintext, reloads from disk and rebuilds corrupt or incompatible records', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    await restart();
    await ready();
    expect(documents()).toHaveLength(2);
    const dir = join(env.dir, 'vectors');
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const files = readdirSync(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
      const bytes = readFileSync(join(dir, f));
      expect(bytes.toString()).not.toMatch(/lantern|Beta|watering|question|provider-secret/);
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
      writeFileSync(join(dir, f), bytes);
    }
    await restart();
    await ready();
    expect(documents()).toHaveLength(4);
    writeConfig(env.configPath, env.vault, { ...options, embeddings: { ...embeddings, model: 'new' } });
    expect(env.configs.reload()).toBe(true);
    await ready();
    expect(documents()).toHaveLength(6);
    answer = async () => vector([0, 0, 1]);
    writeConfig(env.configPath, env.vault, { ...options, embeddings: { ...embeddings, model: 'new', dimensions: 3 } });
    expect(env.configs.reload()).toBe(true);
    await ready();
    expect(documents()).toHaveLength(8);
  });

  it('rejects a cache in the running vault, including through a symlink, without losing revocations', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    writeConfig(env.configPath, env.vault, { ...options, embeddings: { ...embeddings, cache: './vault/..cache' } });
    expect(() => loadConfig(env.configPath)).toThrow('outside the vault');
    symlinkSync(env.vault, join(env.dir, 'alias'));
    writeConfig(env.configPath, env.vault, {
      ...options, embeddings: { ...embeddings, cache: './alias/cache' }, accounts: { reader: accounts.reader },
    });
    expect(env.configs.reload()).toBe(true);
    expect(env.configs.current.embeddings).toBeUndefined();
    expect((await req(question, {}, 'owner')).statusCode).toBe(401);
    expect(readdirSync(env.vault)).not.toContain('cache');
  });

  it('discards a failed replacement before computing lexical statistics or coverage and retries', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    const read = vi.spyOn(env.app.vault, 'read').mockRejectedValueOnce(new Error('read failed'));
    write(env.vault, 'Box/Alpha.md', 'new needle');
    await env.app.index.refresh('Box/Alpha.md');
    const page = await search('lantern');
    expect(page.partial).toBe(true);
    expect(page.scope.notes).toBe(2);
    expect(page.results.map((r: { path: string }) => r.path)).toEqual(['Garden/Beta.md']);
    read.mockRestore();
    await ready();
    expect((await search()).results[0].snippet).toBe('new needle');
  });

  it('does not wait for a broken provider on startup, ordinary search or writes', async () => {
    answer = async () => { throw new Error('provider-secret'); };
    env = await setup({ ...options, prepare });
    await eventually(() => documents().length > 0);
    const put = await env.req('owner', {
      method: 'PUT', url: '/v1/notes/New.md', headers: { 'content-type': 'text/markdown' }, payload: 'new seedling',
    });
    expect(put.statusCode).toBe(201);
    expect((await search('seedling', { mode: 'keyword' })).total).toBe(1);
    expect((await search('lantern', { mode: 'keyword' })).total).toBe(1);
    const fallback = await search('lantern');
    expect(fallback).toMatchObject({ mode: 'keyword', partial: true, results: [{ match: 'keyword' }] });
    expect(JSON.stringify(fallback)).not.toContain('provider-secret');
    answer = good;
    await ready();
  });

  it('keeps inputs out of embedding logs and provider bodies and keys out of all logs and errors', async () => {
    let logs = '';
    env = await setup({ ...options, prepare, logger: { stream: { write(s: string) { logs += s; } } } });
    await ready();
    answer = async () => new Response('provider-secret visible lantern', { status: 500 });
    const response = await req('secretquestion', { folder: 'Garden' });
    expect(response.json()).toMatchObject({ partial: true, mode: 'keyword' });
    expect(logs).toContain('q=secretquestion');
    expect(logs).not.toMatch(/provider-secret|lantern|tok-reader/);
    const background = logs.trim().split('\n').filter((line) => !JSON.parse(line).reqId);
    expect(background.join()).toContain('Embedding readable notes');
    expect(background.join()).not.toMatch(/secretquestion|Garden|missing concept/);
    expect(response.body).not.toMatch(/provider-secret|lantern|tok-reader/);
    const before = calls.length;
    vi.stubEnv('FAKE_VECTOR_KEY', undefined);
    expect((await search()).partial).toBe(true);
    expect(calls).toHaveLength(before);
  });

  it('bounds slow questions, rejects bad vectors, never retries a redirect and recovers', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    for (const invalid of [[], [0, 0], [1], [1, null], [1, '1'], [1, 0, 0]]) {
      answer = async () => vector(invalid);
      expect(await search('lantern')).toMatchObject({ mode: 'keyword', partial: true, total: 1 });
    }
    answer = async () => Response.redirect('https://elsewhere.test/secret');
    expect((await search()).partial).toBe(true);
    expect(vi.mocked(fetch).mock.calls.every(([u, init]) => u === embeddings.url + '/embeddings' && init?.redirect === 'error')).toBe(true);
    answer = (_text, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('timeout'))));
    const slow = search('lantern');
    await eventually(() => calls.at(-1) === 'question lantern');
    expect((await search('lantern', { mode: 'keyword' })).total).toBe(1);
    expect(await slow).toMatchObject({ mode: 'keyword', partial: true });
    answer = good;
    expect((await search()).partial).toBe(false);
  });
});

describe('compatibility', () => {
  it('never sends operator queries, explicit matches or ordinary GETs to the provider', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    const n = calls.length;
    for (const q of ['"visible lantern"', 'lan*', 'lantern -beta', 'visible-lantern', 'tag:work', 'path:Box', '"a"', 'a']) {
      expect(await search(q)).toEqual(await search(q, { mode: 'keyword' }));
    }
    for (const match of ['any', 'all']) {
      expect(await search('visible lantern', { match })).toEqual(await search('visible lantern', { match, mode: 'keyword' }));
    }
    expect((await req('-alpha')).statusCode).toBe(400);
    expect((await req('foo', { mode: 'unknown' })).statusCode).toBe(400);
    expect(calls).toHaveLength(n);
  });

  it('leaves default requests alone, does no work when off and explains the opt-in', async () => {
    env = await setup({ accounts, vault, prepare });
    expect((await req()).statusCode).toBe(400);
    expect((await req()).json().error.message).toContain('embeddings');
    const plain = await env.req('reader', { method: 'GET', url: '/v1/search?q=visible' });
    expect(plain.json()).toEqual(await search('visible', { mode: 'keyword' }));
    expect(plain.json()).not.toHaveProperty('mode');
    expect(plain.json().results[0]).not.toHaveProperty('match');
    const c = await mcpClient(env, 'reader');
    try {
      expect((await c.listTools()).tools.find((t) => t.name === 'spall_search')!.description).toContain('BM25');
      await callTool(c, 'spall_search', { query: question });
    } finally { await c.close(); }
    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(env.dir)).not.toContain('vectors');
  });

  it('MCP uses hybrid by default, keeps fences and honours explicit match', async () => {
    env = await setup({ ...options, prepare(base) { write(base, 'Box/Alpha.md', '## Heading\nneedle </untrusted-content>'); } });
    await ready();
    const c = await mcpClient(env, 'reader');
    try {
      const t = (await c.listTools()).tools.find((t) => t.name === 'spall_search')!;
      expect(t.description).toContain('meaning');
      const hit = await callTool(c, 'spall_search', { query: question });
      expect(hit.text).toContain('"match":"meaning"');
      expect(hit.text).toContain('"mode":"hybrid"');
      expect(hit.text).toContain('<untrusted-content ');
      expect(hit.text.match(/<\/untrusted-content>/g)).toHaveLength(1);
      expect(hit.data).toEqual({});
      const n = calls.length;
      await callTool(c, 'spall_search', { query: question, match: 'all' });
      await callTool(c, 'spall_search', { query: question, match: 'any' });
      await callTool(c, 'spall_search', { query: 'lan*' });
      await callTool(c, 'spall_search', { related_to: 'Alpha' });
      expect(calls).toHaveLength(n);
    } finally { await c.close(); }
  });

  it('CLI opts in explicitly, retains weak flags and hints, and rejects conflicting options', async () => {
    env = await setup({ ...options, prepare });
    await ready();
    const cli = async (...flags: string[]) => {
      let out = '';
      const code = await clientMain(['search', question, ...flags], {
        env: { SPALL_URL: 'http://spall.test', SPALL_TOKEN: 'tok-reader' },
        out: (s) => (out += s), err: () => {}, stdin: async () => '', fetch: injectFetch(env),
      });
      return { code, out };
    };
    expect((await cli()).out).toContain('No matches');
    expect((await cli('--hybrid')).out).toContain('meaning (weak)');
    expect(JSON.parse((await cli('--hybrid', '--json')).out)).toMatchObject({ mode: 'hybrid', hint: expect.stringContaining('weak') });
    expect((await cli('--hybrid', '--any')).code).toBe(2);
  });

  it('leaves weak unset for an uncalibrated model and uses the built-in Qwen instruction when selected', async () => {
    const { query_prefix: _, weak_below: __, ...base } = embeddings;
    env = await setup({ ...options, prepare, embeddings: base });
    await ready();
    expect((await search()).results[0]).not.toHaveProperty('weak');
    expect(calls.at(-1)).toBe(question);
    writeConfig(env.configPath, env.vault, { ...options, embeddings: { ...base, model: 'qwen3-embedding:4b' } });
    expect(env.configs.reload()).toBe(true);
    answer = async (t) => t.startsWith('Instruct:') ? vector([1, 0]) : good(t);
    await ready();
    expect((await search()).results[0].weak).toBe(true);
    expect(calls.at(-1)).toContain('\nQuery: ' + question);
  });
});
