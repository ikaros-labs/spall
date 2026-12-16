import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setup, type TestEnv } from './helpers.js';

/**
 * A generated vault of 5,000 notes in 50 folders, each with 8 links (some by path, some to
 * nothing), two tags and an attachment embed. The graph comes from the in-memory index, so a
 * request stays below the 200 ms budget on a real vault (~2,400 notes); the bound here is looser so a busy CI machine doesn't
 * fail it, and the measured time is printed.
 */
const NOTES = 5000;
const FOLDERS = 50;

let env: TestEnv;
let fixture: string;
beforeAll(async () => {
  fixture = mkdtempSync(path.join(tmpdir(), 'spall-graph-bench-'));
  for (let f = 0; f < FOLDERS; f++) mkdirSync(path.join(fixture, `${f}. Folder ${f}`), { recursive: true });
  const notePath = (i: number) => `${i % FOLDERS}. Folder ${i % FOLDERS}/Note ${i}`;
  for (let i = 0; i < NOTES; i++) {
    const links = [1, 7, 31, 101, 997].map((d) => `[[Note ${(i + d) % NOTES}]]`);
    links.push(`[[${notePath((i * 13) % NOTES)}]]`, `[[Missing ${i % 300}]]`, `![[img ${i % 100}.png]]`);
    const text = `---\ntags: [topic/${i % 20}]\ncreated: 2026-01-01\n---\n# Note ${i}\n\nSome words about note ${i}. ${links.join(' ')} #area${i % 7}\n`;
    writeFileSync(path.join(fixture, `${notePath(i)}.md`), text);
  }
  for (let j = 0; j < 100; j++) writeFileSync(path.join(fixture, `0. Folder 0/img ${j}.png`), 'png');
  env = await setup({ fixture, accounts: { admin: { access: { '.': 'read' } }, half: { access: { '.': 'read', '1. Folder 1': 'none' } } } });
}, 120_000);
afterAll(async () => {
  await env?.cleanup();
  rmSync(fixture, { recursive: true, force: true });
});

/** Median time of five requests. A different `exclude_folder` (of a folder that doesn't exist) each time defeats the cache. */
async function timed(account: string, url: string, cold = true) {
  const times: number[] = [];
  let body: { stats: Record<string, number> } | null = null;
  for (let run = 0; run < 5; run++) {
    const t0 = performance.now();
    const res = await env.req(account, { method: 'GET', url: cold ? `${url}&exclude_folder=none-${run}-${Math.random()}` : url });
    times.push(performance.now() - t0);
    expect(res.statusCode).toBe(200);
    body = res.json();
  }
  times.sort((a, b) => a - b);
  return { median: times[2]!, body: body! };
}

describe('GET /v1/graph on a 5,000-note vault', () => {
  it('builds the whole graph from the index quickly', async () => {
    const all = await timed('admin', '/v1/graph?attachments=true&unresolved=true&tags=true');
    console.log(`graph of ${all.body.stats.notes} notes, ${all.body.stats.edges} edges, built: median ${all.median.toFixed(1)} ms`);
    expect(all.body.stats).toMatchObject({ notes: NOTES, attachments: 100, unresolved: 300 });
    expect(all.median).toBeLessThan(1000);

    const again = await timed('admin', '/v1/graph?attachments=true&unresolved=true&tags=true', false);
    console.log(`the same graph again (cached until the vault changes): median ${again.median.toFixed(1)} ms`);
    expect(again.median).toBeLessThan(1000);

    const scoped = await timed('half', '/v1/graph?exclude_tag=topic/3');
    console.log(`graph with a hidden folder and a tag filter, built: median ${scoped.median.toFixed(1)} ms`);
    expect(scoped.body.stats.notes).toBe(NOTES - 100 - 250); // folder 1 hidden, topic/3 excluded (no overlap)
    expect(scoped.median).toBeLessThan(1000);
  });
});
