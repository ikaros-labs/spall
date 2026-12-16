import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setup, type TestEnv } from './helpers.js';

const ACCOUNTS = {
  admin: { access: { '.': 'read' } },
  thinker: { access: { thoughts: 'read' } },
  rooted: { root: 'thoughts', access: { '.': 'read' } },
  nobody: { access: { Empty: 'read' } },
};

const FILES: Record<string, string> = {
  'thoughts/foo.md':
    '---\ncreated: 2026-01-02T03:04:05Z\ntags: [idea]\naliases: [Foo alias]\n---\n' +
    'See [[bar]] and [[bar|again]] and [b](bar.md). [[Secret]] [[Nowhere]] [[foo]] ![[pic.png]] #ML/deep\n',
  'thoughts/bar.md': '# Bar\n\nUp to [[1. Projects/baz]] and back to [[foo]]. #IDEA\n',
  'thoughts/pic.png': 'png',
  'thoughts-old/old.md': 'Old take on [[foo]]. #old\n',
  '1. Projects/baz.md': 'Project #ml linking [[foo]] and [missing](gone.md).\n',
  '4. Archives/arch.md': 'Archived [[baz]] #archive\n',
  'Private/Secret.md': 'Secret [[foo]]\n',
  'Empty/.keep.md': '',
};

let env: TestEnv;
let fixture: string;
beforeAll(() => {
  fixture = mkdtempSync(path.join(tmpdir(), 'spall-graph-fixture-'));
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(fixture, rel)), { recursive: true });
    writeFileSync(path.join(fixture, rel), text);
  }
});
afterAll(() => rmSync(fixture, { recursive: true, force: true }));
beforeEach(async () => {
  env = await setup({ fixture, accounts: ACCOUNTS });
});
afterEach(() => env.cleanup());

type Body = {
  nodes: { id: string; kind: string; [k: string]: unknown }[];
  edges: { source: string; target: string; kind: string; count: number; embed?: true }[];
  stats: Record<string, number>;
  generated_at: string;
};
const graph = async (account: string, url: string, headers: Record<string, string> = {}) => {
  const res = await env.req(account, { method: 'GET', url, headers });
  return { status: res.statusCode, headers: res.headers, body: (res.body ? res.json() : null) as Body };
};
const ids = (b: Body) => b.nodes.map((n) => n.id);
const edges = (b: Body) => b.edges.map((e) => `${e.source} -> ${e.target}${e.kind === 'tag' ? ' (tag)' : ''} x${e.count}`);

describe('GET /v1/graph', () => {
  it('returns every readable note and the links between them', async () => {
    const { status, body, headers } = await graph('admin', '/v1/graph');
    expect(status).toBe(200);
    expect(headers.etag).toMatch(/^"sha256:[0-9a-f]{16}"$/);
    expect(ids(body)).toEqual(['1. Projects/baz.md', '4. Archives/arch.md', 'Private/Secret.md', 'thoughts-old/old.md', 'thoughts/bar.md', 'thoughts/foo.md']);
    // Duplicates collapse into count (wiki and markdown links alike); the self-link is dropped.
    expect(edges(body)).toEqual([
      '1. Projects/baz.md -> thoughts/foo.md x1',
      '4. Archives/arch.md -> 1. Projects/baz.md x1',
      'Private/Secret.md -> thoughts/foo.md x1',
      'thoughts-old/old.md -> thoughts/foo.md x1',
      'thoughts/bar.md -> 1. Projects/baz.md x1',
      'thoughts/bar.md -> thoughts/foo.md x1',
      'thoughts/foo.md -> Private/Secret.md x1',
      'thoughts/foo.md -> thoughts/bar.md x3',
    ]);
    expect(body.edges.every((e) => e.kind === 'link' && e.embed === undefined)).toBe(true);
    expect(body.nodes.find((n) => n.id === 'thoughts/foo.md')).toEqual({
      id: 'thoughts/foo.md',
      kind: 'note',
      title: 'foo',
      folder: 'thoughts',
      tags: ['#idea', '#ML/deep'],
      mtime: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      ctime: '2026-01-02T03:04:05.000Z',
      words: 11,
      aliases: ['Foo alias'],
    });
    expect(body.nodes.find((n) => n.id === '1. Projects/baz.md')).toMatchObject({ folder: '1. Projects', aliases: [] });
    expect(body.stats).toEqual({ notes: 6, edges: 8, attachments: 0, unresolved: 0, tags: 0 });
    expect(Date.parse(body.generated_at)).toBeGreaterThan(0);
  });

  it('shows an account only what it can read, and no edge to a hidden note', async () => {
    const { body } = await graph('thinker', '/v1/graph?attachments=true&tags=true');
    expect(body.nodes.filter((n) => n.kind === 'note').map((n) => n.id)).toEqual(['thoughts/bar.md', 'thoughts/foo.md']);
    expect(JSON.stringify(body)).not.toMatch(/Secret|baz|Private|Projects|old\.md/);
    expect(edges(body).filter((e) => !e.includes('(tag)'))).toEqual([
      'thoughts/bar.md -> thoughts/foo.md x1',
      'thoughts/foo.md -> thoughts/bar.md x3',
      'thoughts/foo.md -> thoughts/pic.png x1',
    ]);
    // With unresolved=true, Secret (hidden) and baz (no grant) look exactly like Nowhere (missing):
    // unresolved nodes named by the link text, and no path of theirs.
    const withUnresolved = (await graph('thinker', '/v1/graph?unresolved=true')).body;
    expect(withUnresolved.nodes.filter((n) => n.kind === 'unresolved')).toEqual([
      { id: '1. Projects/baz', kind: 'unresolved', title: '1. Projects/baz' },
      { id: 'Nowhere', kind: 'unresolved', title: 'Nowhere' },
      { id: 'Secret', kind: 'unresolved', title: 'Secret' },
    ]);
    expect(JSON.stringify(withUnresolved)).not.toMatch(/Private|baz\.md|old\.md/);
    // A folder it can't see is a 404, the same as one that doesn't exist.
    const hidden = await graph('thinker', '/v1/graph/Private');
    const missing = await graph('thinker', '/v1/graph/Nope');
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect((hidden.body as unknown as { error: { code: string } }).error.code).toBe('not_found');
  });

  it('uses paths relative to the account root', async () => {
    const { body } = await graph('rooted', '/v1/graph');
    expect(ids(body)).toEqual(['bar.md', 'foo.md']);
    expect(body.nodes.find((n) => n.id === 'foo.md')).toMatchObject({ folder: '' });
    expect(edges(body)).toEqual(['bar.md -> foo.md x1', 'foo.md -> bar.md x3']);
  });

  it('scopes to the folder in the path', async () => {
    const { status, body } = await graph('admin', '/v1/graph/thoughts');
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['thoughts/bar.md', 'thoughts/foo.md']);
    expect(edges(body)).toEqual(['thoughts/bar.md -> thoughts/foo.md x1', 'thoughts/foo.md -> thoughts/bar.md x3']);
  });

  it('include_folder and exclude_folder match whole folder names, spaces and dots included', async () => {
    const notes = async (q: string) => ids((await graph('admin', `/v1/graph?${q}`)).body);
    // `thoughts` must not match `thoughts-old/`.
    expect(await notes('include_folder=thoughts')).toEqual(['thoughts/bar.md', 'thoughts/foo.md']);
    expect(await notes('include_folder=thoughts/')).toEqual(['thoughts/bar.md', 'thoughts/foo.md']);
    expect(await notes('include_folder=thoughts&include_folder=4.%20Archives')).toEqual(['4. Archives/arch.md', 'thoughts/bar.md', 'thoughts/foo.md']);
    expect(await notes('exclude_folder=thoughts&exclude_folder=Private')).toEqual(['1. Projects/baz.md', '4. Archives/arch.md', 'thoughts-old/old.md']);
    // Exclude wins over include.
    expect(await notes('include_folder=thoughts&exclude_folder=thoughts')).toEqual([]);
    // A folder the account can't read matches nothing, like one that doesn't exist.
    expect((await graph('thinker', '/v1/graph?include_folder=Private')).body.nodes).toEqual([]);
    expect((await graph('admin', '/v1/graph?include_folder=..')).status).toBe(400);
  });

  it('include_tag and exclude_tag ignore # and case and cover nested tags', async () => {
    const notes = async (q: string) => ids((await graph('admin', `/v1/graph?${q}`)).body);
    // `ml` matches `#ml` and `#ML/deep`; `m` matches neither.
    expect(await notes('include_tag=ml')).toEqual(['1. Projects/baz.md', 'thoughts/foo.md']);
    expect(await notes('include_tag=%23ML')).toEqual(['1. Projects/baz.md', 'thoughts/foo.md']);
    expect(await notes('include_tag=m')).toEqual([]);
    expect(await notes('include_tag=ml/deep')).toEqual(['thoughts/foo.md']);
    // Several includes combine as folder OR tag; exclude always wins.
    expect(await notes('include_tag=ml&include_folder=4.%20Archives')).toEqual(['1. Projects/baz.md', '4. Archives/arch.md', 'thoughts/foo.md']);
    expect(await notes('include_tag=ml&exclude_tag=idea')).toEqual(['1. Projects/baz.md']);
    expect(await notes('exclude_tag=ML')).toEqual(['4. Archives/arch.md', 'Private/Secret.md', 'thoughts-old/old.md', 'thoughts/bar.md']);
    expect((await graph('admin', '/v1/graph?include_tag=%23')).status).toBe(400);
  });

  it('drops edges to notes filtered out', async () => {
    const { body } = await graph('admin', '/v1/graph?include_folder=thoughts&unresolved=true');
    // baz and Secret exist, just out of scope: not unresolved.
    expect(edges(body)).toEqual([
      'thoughts/bar.md -> thoughts/foo.md x1',
      'thoughts/foo.md -> Nowhere x1',
      'thoughts/foo.md -> thoughts/bar.md x3',
    ]);
  });

  it('tags=true adds tag nodes and tag edges', async () => {
    const { body } = await graph('admin', '/v1/graph?tags=true&include_folder=thoughts&include_folder=1.%20Projects');
    // One node per tag in any case, written as in the first note (by path) that has it: bar's
    // #IDEA comes before foo's #idea.
    expect(body.nodes.filter((n) => n.kind === 'tag')).toEqual([
      { id: '#IDEA', kind: 'tag', title: '#IDEA' },
      { id: '#ml', kind: 'tag', title: '#ml' },
      { id: '#ML/deep', kind: 'tag', title: '#ML/deep' },
    ]);
    expect(edges(body).filter((e) => e.includes('(tag)'))).toEqual([
      '1. Projects/baz.md -> #ml (tag) x1',
      'thoughts/bar.md -> #IDEA (tag) x1',
      'thoughts/foo.md -> #IDEA (tag) x1',
      'thoughts/foo.md -> #ML/deep (tag) x1',
    ]);
    // Notes keep their tags as written.
    expect(body.nodes.find((n) => n.id === 'thoughts/foo.md')?.tags).toEqual(['#idea', '#ML/deep']);
    // A note that only the thinker's graph has decides the case there; hidden notes never do.
    const thinker = (await graph('thinker', '/v1/graph?tags=true')).body;
    expect(thinker.nodes.filter((n) => n.kind === 'tag').map((n) => n.id)).toEqual(['#IDEA', '#ML/deep']);
    expect(body.stats.tags).toBe(3);
  });

  it('unresolved=true adds links to nothing, wikilinks and markdown links, by link text', async () => {
    const { body } = await graph('admin', '/v1/graph?unresolved=true');
    expect(body.nodes.filter((n) => n.kind === 'unresolved')).toEqual([
      { id: 'Nowhere', kind: 'unresolved', title: 'Nowhere' },
      { id: 'gone.md', kind: 'unresolved', title: 'gone.md' },
    ]);
    expect(body.stats.unresolved).toBe(2);
  });

  it('gives an unresolved link whose text is a note id an id of its own', async () => {
    // Markdown links resolve relative to the note: this one points at thoughts/1. Projects/baz.md.
    writeFileSync(path.join(env.vault, 'thoughts/abs.md'), '[p](1.%20Projects/baz.md)\n');
    await env.app.index.refresh('thoughts/abs.md');
    const { body } = await graph('admin', '/v1/graph?unresolved=true&include_folder=thoughts&include_folder=1.%20Projects');
    expect(body.nodes.filter((n) => n.kind === 'unresolved').map((n) => [n.id, n.title])).toContainEqual([
      'unresolved:1. Projects/baz.md',
      '1. Projects/baz.md',
    ]);
    expect(edges(body)).toContain('thoughts/abs.md -> unresolved:1. Projects/baz.md x1');
    expect(edges(body)).not.toContain('thoughts/abs.md -> 1. Projects/baz.md x1');
    // Where baz can't be read, nothing collides and the id is the plain link text.
    const thinker = (await graph('thinker', '/v1/graph?unresolved=true')).body;
    expect(edges(thinker)).toContain('thoughts/abs.md -> 1. Projects/baz.md x1');
  });

  it('attachments=true adds linked files, with embed on the edge', async () => {
    const { body } = await graph('admin', '/v1/graph?attachments=true');
    expect(body.nodes.filter((n) => n.kind === 'attachment')).toEqual([
      { id: 'thoughts/pic.png', kind: 'attachment', title: 'pic.png', folder: 'thoughts', mtime: expect.any(String), ctime: expect.any(String) },
    ]);
    expect(body.edges.find((e) => e.target === 'thoughts/pic.png')).toEqual({ source: 'thoughts/foo.md', target: 'thoughts/pic.png', kind: 'link', count: 1, embed: true });
    expect(body.stats.attachments).toBe(1);
    // Not unless asked for.
    expect((await graph('admin', '/v1/graph')).body.nodes.some((n) => n.kind === 'attachment')).toBe(false);
  });

  it('sends an ETag and answers 304 to If-None-Match until the graph changes', async () => {
    const first = await graph('admin', '/v1/graph');
    const tag = first.headers.etag as string;
    const again = await graph('admin', '/v1/graph', { 'if-none-match': tag });
    expect(again.status).toBe(304);
    expect(again.headers.etag).toBe(tag);
    // Each query and each account has its own graph.
    expect((await graph('admin', '/v1/graph?tags=true')).headers.etag).not.toBe(tag);
    expect((await graph('thinker', '/v1/graph', { 'if-none-match': tag })).status).toBe(200);
    // A change the thinker can't see leaves its graph exactly as it was, generated_at included.
    const before = await graph('thinker', '/v1/graph');
    writeFileSync(path.join(env.vault, 'Private/Secret.md'), 'Changed [[foo]] #new\n');
    await env.app.index.refresh('Private/Secret.md');
    const after = await graph('thinker', '/v1/graph', { 'if-none-match': before.headers.etag as string });
    expect(after.status).toBe(304);
    expect((await graph('thinker', '/v1/graph')).body).toEqual(before.body);
    writeFileSync(path.join(env.vault, 'thoughts/new.md'), 'New [[foo]]\n');
    await env.app.index.refresh('thoughts/new.md');
    const changed = await graph('admin', '/v1/graph', { 'if-none-match': tag });
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).not.toBe(tag);
  });

  it('is empty, not an error, when nothing is readable', async () => {
    const { status, body } = await graph('nobody', '/v1/graph?unresolved=true&tags=true&attachments=true');
    expect(status).toBe(200);
    expect(body.nodes).toEqual([]);
    expect(body.edges).toEqual([]);
    expect(body.stats).toEqual({ notes: 0, edges: 0, attachments: 0, unresolved: 0, tags: 0 });
  });

  it('needs a token', async () => {
    expect((await graph(null as unknown as string, '/v1/graph')).status).toBe(401);
  });
});

/**
 * Two vaults that differ only in whether `Private/Target.md` (and an attachment and a note linking
 * back) exist. An account that can't read `Private` must get byte-identical answers from both.
 */
describe('a hidden note is indistinguishable from a missing one', () => {
  const VISIBLE: Record<string, string> = {
    'thoughts/foo.md':
      '---\ncreated: 2026-01-01\n---\n[[Target]] [[Private/Target]] [t](../Private/Target.md) ![[Private/pic.png]] [[Target]] [[foo]]\n',
    'thoughts/bar.md': '---\ncreated: 2026-01-01\n---\n[[foo]] #x\n',
  };
  const HIDDEN: Record<string, string> = {
    'Private/Target.md': '---\ntags: [x]\n---\nBack to [[foo]] and [[bar]]. #X\n',
    'Private/pic.png': 'png',
    'Private/foo.md': 'A second foo, unreadable.\n',
  };
  const accounts = { thinker: { access: { thoughts: 'read' } }, hider: { access: { '.': 'read', Private: 'none' } } };

  async function answers(withHidden: boolean) {
    const dir = mkdtempSync(path.join(tmpdir(), 'spall-graph-hidden-'));
    const files = { ...VISIBLE, ...(withHidden ? HIDDEN : {}) };
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), text);
    }
    const pinned = new Date('2026-06-01T00:00:00Z');
    const e = await setup({
      fixture: dir,
      accounts,
      prepare: (vault) => {
        for (const rel of Object.keys(VISIBLE)) utimesSync(path.join(vault, rel), pinned, pinned);
      },
    });
    try {
      const out: Record<string, unknown> = {};
      for (const account of Object.keys(accounts)) {
        for (const q of ['', '?unresolved=true&attachments=true&tags=true']) {
          const res = await e.req(account, { method: 'GET', url: `/v1/graph${q}` });
          const { generated_at: _, ...body } = res.json();
          out[`${account} graph${q}`] = { status: res.statusCode, etag: res.headers.etag, body };
        }
        const note = await e.req(account, { method: 'GET', url: '/v1/notes/thoughts/foo.md?include=backlinks', headers: { accept: 'application/json' } });
        const bar = await e.req(account, { method: 'GET', url: '/v1/notes/thoughts/bar.md?include=backlinks', headers: { accept: 'application/json' } });
        out[`${account} notes`] = [note.json().links, note.json().backlinks, bar.json().backlinks];
      }
      return out;
    } finally {
      await e.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('gives identical graphs, ETags, links and backlinks', async () => {
    const hidden = await answers(true);
    const missing = await answers(false);
    expect(hidden).toEqual(missing);
    // And the hidden targets are plain unresolved links.
    const g = (hidden['thinker graph?unresolved=true&attachments=true&tags=true'] as { body: Body }).body;
    expect(g.nodes.filter((n) => n.kind === 'unresolved').map((n) => n.id)).toEqual(['../Private/Target.md', 'Private/Target', 'Private/pic.png', 'Target']);
    expect(g.nodes.filter((n) => n.kind === 'tag').map((n) => n.id)).toEqual(['#x']);
    expect((hidden['thinker notes'] as unknown[])[0]).toContainEqual({ target: 'Target', path: null, resolved: false });
  });
});
