import { readFileSync, writeFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateToken } from '../src/tokens.js';
import { setup, type TestEnv } from './helpers.js';
import { callTool, mcpClient } from './mcp-helpers.js';

let env: TestEnv;
let logs: string;
const query = 'private words Привет+мир';
const encoded = new URLSearchParams({ q: query }).toString().slice(2);
const records = () => logs.trim().split('\n').map((line) => JSON.parse(line));

async function start(embeddings = false) {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })));
  logs = '';
  env = await setup({
    embeddings: embeddings ? { url: 'https://provider.test/v1', cache: './vectors', model: 'test' } : undefined,
    logger: { stream: { write(s: string) { logs += s; } } },
  });
}

function reload(logQueries: boolean | undefined) {
  const doc = parseDocument(readFileSync(env.configPath, 'utf8'));
  doc.set('server', { port: 9000, log_queries: logQueries });
  writeFileSync(env.configPath, String(doc));
  expect(env.configs.reload()).toBe(true);
  expect(env.configs.current.server.port).toBe(8787);
  expect(env.configs.current.server.logQueries).toBe(logQueries ?? true);
}

function expectPair(url: string, statusCode: number, method = 'GET') {
  const lines = records();
  const start = lines.find((l) => l.req?.url === url);
  expect(start).toMatchObject({ msg: 'incoming request', req: { method, remoteAddress: expect.any(String) } });
  const done = lines.filter((l) => l.reqId === start.reqId && l.msg === 'request completed');
  expect(done).toHaveLength(1);
  expect(done[0]).toMatchObject({ res: { statusCode }, responseTime: expect.any(Number) });
}

afterEach(async () => {
  await env?.cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([false, true])('request logs with embeddings %s', (embeddings) => {
  it('defaults to full URLs, including MCP subrequests, and follows reload', async () => {
    await start(embeddings);
    const url = '/v1/search?q=' + encoded + '&limit=2';
    const other = '/v1/notes/Research/Plan?view=outline';
    for (const path of [url, other]) {
      const r = await env.req('agent', { method: 'GET', url: path });
      expect(r.statusCode).toBe(200);
      expectPair(path, 200);
    }
    const client = await mcpClient(env, 'agent');
    try {
      await callTool(client, 'spall_search', { query });
      const sub = records().find((l) => l.req?.url.includes('fields='));
      expect(sub.req.url).toContain('q=' + encoded);
      expectPair(sub.req.url, 200);
    } finally { await client.close(); }
    expect(logs).not.toContain('tok-agent');
    reload(false);
    logs = '';
    expect((await env.req('agent', { method: 'GET', url })).json().query).toBe(query);
    expectPair('/v1/search?q=[redacted]&limit=2', 200);
    expect(logs).not.toMatch(/private|Привет|%D0/);
    reload(undefined);
    await env.req('agent', { method: 'GET', url });
    expectPair(url, 200);
  });

  it('hides the question for REST and MCP without changing other URL fields or the actual search', async () => {
    await start(embeddings);
    reload(false);
    const client = await mcpClient(env, 'agent');
    try {
      logs = '';
      const response = await callTool(client, 'spall_search', { query, folder: 'Research' });
      expect(response.isError).toBe(false);
      expectPair('/mcp', 200, 'POST');
      const sub = records().find((l) => l.req?.url.startsWith('/v1/search?'));
      expect(sub.req.url).toContain('q=[redacted]&folder=Research');
      expectPair(sub.req.url, 200);
    } finally { await client.close(); }
    const r = await env.req('agent', { method: 'GET', url: '/v1/search?limit=1&%71=' + encoded + '&fields=path%2Cname' });
    expect(r.json().query).toBe(query);
    expectPair('/v1/search?limit=1&%71=[redacted]&fields=path%2Cname', 200);
    expect(logs).not.toMatch(/private|Привет|%D0|tok-agent|Bearer/);
  });
});

it('redacts every q before validation, authentication and route or folder lookup', async () => {
  await start();
  reload(false);
  for (const [url, logged, status] of [
    ['/v1/search?q=firstsecret&mode=keyword&%71=secondsecret', '/v1/search?q=[redacted]&mode=keyword&%71=[redacted]', 400],
    ['/v1/search?%71=secret%ZZ%&limit=0', '/v1/search?%71=[redacted]&limit=0', 400],
    ['/v1/search?q=secret+words&limit=3', '/v1/search?q=[redacted]&limit=3', 401],
    ['/v1/search?folder=Absent&q=secret', '/v1/search?folder=Absent&q=[redacted]', 404],
    ['/v1/search/unknown?q=secret&limit=2', '/v1/search/unknown?q=[redacted]&limit=2', 404],
  ] as const) {
    const r = await env.req(status === 401 ? null : 'agent', { method: 'GET', url });
    expect(r.statusCode).toBe(status);
    expectPair(logged, status);
  }
  expect(logs).not.toMatch(/secret|tok-agent|Bearer/);
});

it('keeps a Spall token out of URLs and unexpected errors even with full query logging', async () => {
  await start();
  const token = generateToken();
  vi.spyOn(env.app.search, 'search').mockRejectedValueOnce(new Error('echo ' + token));
  const r = await env.req('agent', { method: 'GET', url: '/v1/search?q=' + token });
  expect(r.statusCode).toBe(500);
  expectPair('/v1/search?q=[redacted]', 500);
  expect(logs).toContain('echo [redacted]');
  expect(logs).not.toContain(token);
});

it('logs unexpected exceptions with their stack and protects raw and parsed questions in private mode', async () => {
  await start();
  const url = '/v1/search?%71=' + encoded;
  const spy = vi.spyOn(env.app.search, 'search');
  const fail = async (enableLogging = false) => {
    spy.mockImplementationOnce(async () => {
      if (enableLogging) reload(true);
      throw new Error('unexpected search failure ' + query + ' in ' + url, { cause: new Error(query) });
    });
    expect((await env.req('agent', { method: 'GET', url })).statusCode).toBe(500);
    const line = records().find((l) => l.level === 50);
    expect(line.err.message).toContain('unexpected search failure');
    expect(line.err.stack).toContain('request-logging.test.ts');
  };
  await fail();
  expectPair(url, 500);
  expect(records().find((l) => l.level === 50).err.message).toContain(query);
  reload(false);
  logs = '';
  await fail(true);
  expectPair('/v1/search?%71=[redacted]', 500);
  expect(logs).not.toMatch(/private words|private\+words|Привет|%D0|tok-agent/);
});
