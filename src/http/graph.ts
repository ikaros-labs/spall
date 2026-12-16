import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { invalidRequest } from '../errors.js';
import type { Account } from '../config.js';
import { buildGraph, type Graph } from '../graph.js';
import { join, parsePlainPath } from '../paths.js';
import { Ctx, etag, header, iso, parse, parseEtagList, type Services } from './context.js';
import { listableFolder } from './folders.js';
import { doc } from './openapi.js';

const PREFIX = '/v1/graph/';

/** A repeatable query parameter (`?include_tag=a&include_tag=b`), each value capped like other paths. */
const many = z
  .union([z.string().max(1024), z.array(z.string().max(1024)).max(100)])
  .optional()
  .transform((v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]));
const flag = z.enum(['true', 'false']).default('false');

const GraphQuery = z.object({
  include_folder: many.describe('Only notes under this folder, relative to the account root (repeatable; ORed with include_tag)'),
  exclude_folder: many.describe('Leave out notes and attachments under this folder (repeatable; wins over includes)'),
  include_tag: many.describe('Only notes with this tag or a tag nested under it, with or without # and in any case (repeatable)'),
  exclude_tag: many.describe('Leave out notes with this tag or a nested one (repeatable; wins over includes)'),
  attachments: flag.describe('Non-note files that notes link to, as nodes of kind attachment'),
  unresolved: flag.describe('Links to nothing the account can read (missing or hidden alike), as nodes of kind unresolved named by the link text'),
  tags: flag.describe('Tag nodes (#tag, matched in any case, written as in the first note that has it) with tag edges from each note'),
});

const folders = (ctx: Ctx, list: string[]) => list.map((f) => join(ctx.toVault(parsePlainPath(f))));

function tagFilters(list: string[], name: string): string[] {
  return list.map((t) => {
    const tag = t.trim().replace(/^#/, '').toLowerCase();
    if (tag === '') throw invalidRequest(`${name} must not be empty`);
    return tag;
  });
}

/**
 * The last few graphs of each account, valid while the index is unchanged. A config reload makes
 * new Account objects, so changed grants never see an old graph. Polling with If-None-Match is
 * then a lookup.
 */
const CACHE_PER_ACCOUNT = 4;
const cache = new WeakMap<Account, Map<string, { version: number; rev: string; json: string; at: number }>>();

function cached(ctx: Ctx, key: string, build: () => Graph) {
  const version = ctx.s.index.version;
  let mine = cache.get(ctx.account);
  if (!mine) cache.set(ctx.account, (mine = new Map()));
  const hit = mine.get(key);
  if (hit && hit.version === version) return hit;
  const json = JSON.stringify(build());
  const rev = `sha256:${createHash('sha256').update(json).digest('hex').slice(0, 16)}`;
  // A change elsewhere in the vault (a hidden note, say) rebuilds the graph but must not show:
  // the same graph keeps the time it was first built.
  const entry = { version, json, rev, at: hit && hit.rev === rev ? hit.at : Date.now() };
  mine.delete(key);
  mine.set(key, entry);
  if (mine.size > CACHE_PER_ACCOUNT) mine.delete(mine.keys().next().value!);
  return entry;
}

export function graphRoutes(app: FastifyInstance, s: Services) {
  const graphDoc = {
    summary: 'The note → link graph the account can read, from the in-memory index',
    description:
      'Nodes are notes (plus attachments, unresolved links and tags when asked for) and edges are directed links, duplicates collapsed into `count`. ' +
      'Links to readable notes that are filtered out are dropped. A link to nothing the account can read is unresolved (named by its link text), whether its target is missing or hidden. ' +
      '`ctime` is the frontmatter `created` when it is a date, else the file\'s birth time (mtime where the filesystem has none). Sends an ETag; If-None-Match gives 304.',
    tag: 'Graph',
    query: GraphQuery,
  };
  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const ctx = new Ctx(req, s);
    const q = parse(GraphQuery, req.query, 'query');
    const segs = ctx.urlPath(PREFIX);
    // The account root needs no lookup; a folder below it must be one the account can see.
    const scope = segs.length > ctx.account.root.length ? (await listableFolder(ctx, segs)).path : join(segs);
    const opts = {
      scope,
      includeFolders: folders(ctx, q.include_folder),
      excludeFolders: folders(ctx, q.exclude_folder),
      includeTags: tagFilters(q.include_tag, 'include_tag'),
      excludeTags: tagFilters(q.exclude_tag, 'exclude_tag'),
      attachments: q.attachments === 'true',
      unresolved: q.unresolved === 'true',
      tags: q.tags === 'true',
    };
    const { rev, json, at } = cached(ctx, JSON.stringify(opts), () =>
      buildGraph(s.index, { visible: ctx.visible, toApi: (p) => ctx.toApi(p) }, opts),
    );
    reply.header('etag', etag(rev));
    const inm = parseEtagList(header(req, 'if-none-match'));
    if (inm && (inm.includes(rev) || inm.includes('*'))) return reply.code(304).send();
    // The ETag covers the graph, not the time it was built.
    return reply.type('application/json').send(`${json.slice(0, -1)},"generated_at":${JSON.stringify(iso(at))}}`);
  };
  app.get('/v1/graph', { schema: doc(graphDoc) }, handler);
  app.get('/v1/graph/*', { schema: doc({ ...graphDoc, url: '/v1/graph/{path}' }) }, handler);
}
