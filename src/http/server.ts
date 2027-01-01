import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import type { Account } from '../config.js';
import { ApiError } from '../errors.js';
import { INJECT_HEADER, isInjected, VIA_HEADER } from '../mcp/caller.js';
import { hashToken, isExpired } from '../tokens.js';
import { baseRoutes } from './bases.js';
import { Ctx, header, sendError, type Services } from './context.js';
import { fileRoutes } from './files.js';
import { folderRoutes } from './folders.js';
import { graphRoutes } from './graph.js';
import { mcpRoutes } from './mcp.js';
import { visibleTools } from '../mcp/tools.js';
import { noteRoutes } from './notes.js';
import { doc, registerOpenApi, version } from './openapi.js';
import { searchRoutes } from './search.js';
import { statsRoutes } from './stats.js';
import { suggestPaths } from './suggest.js';

/** Routes that need a bearer token: the REST API and the MCP endpoint. */
export function isAuthed(url: string): boolean {
  const pathname = url.split('?')[0]!;
  return url.startsWith('/v1/') || pathname === '/v1' || pathname === '/mcp';
}

/** Longest accepted request URL (path plus query string). */
const MAX_URL = 16 * 1024;

// Work on the raw query string: retain the exact spelling of other parameters,
// even on invalid requests. The only percent encoding of the name "q" is "%71".
const QUERY_VALUE = /(^|&)(q|%71)=([^&]*)/g;

function logUrl(url: string) {
  const start = url.indexOf('?') + 1;
  return start ? url.slice(0, start) + url.slice(start).replace(QUERY_VALUE, '$1$2=[redacted]') : url;
}

/** An exception can echo the raw URL or a parsed search term in both message
 * and stack. Do not copy arbitrary properties or nested causes in private mode. */
function privateSearchError(err: unknown, req: FastifyRequest) {
  if (!(err instanceof Error)) return new Error('Search failed');
  const query = req.url.slice(req.url.indexOf('?') + 1);
  const { q } = req.query as { q?: string | string[] };
  const values = new Set((Array.isArray(q) ? q : [q ?? '']).map((v) => v.trim()));
  for (const m of query.matchAll(QUERY_VALUE)) values.add(m[3]!);
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (token) values.add(token);
  const hidden = [...values].filter(Boolean).sort((a, b) => b.length - a.length);
  const scrub = (text: string) => hidden.reduce((s, value) => s.replaceAll(value, '[redacted]'), text);
  const safe = new Error(scrub(err.message));
  safe.name = scrub(err.name);
  safe.stack = err.stack && scrub(err.stack);
  return safe;
}

/** Fixed-window rate limit per account. */
class RateLimiter {
  private windows = new Map<string, { start: number; count: number; limit: number }>();

  /** Returns 0 when allowed, otherwise seconds until the window resets. */
  take(account: Account, now = Date.now()): number {
    const { limit, windowMs } = account.rateLimit;
    let w = this.windows.get(account.name);
    if (!w || now - w.start >= windowMs || w.limit !== limit) {
      w = { start: now, count: 0, limit };
      this.windows.set(account.name, w);
    }
    if (w.count >= limit) return Math.max(1, Math.ceil((w.start + windowMs - now) / 1000));
    w.count++;
    return 0;
  }
}

export function buildServer(s: Services, opts: { logger?: FastifyServerOptions['logger'] } = {}): FastifyInstance {
  const logger = typeof opts.logger === 'object' ? opts.logger : {};
  const privateRequests = new WeakSet<FastifyRequest>();
  const app = Fastify({
    logger: opts.logger && {
      ...logger,
      hooks: {
        ...logger.hooks,
        // Also protect a Spall token pasted into a URL or echoed by an exception.
        streamWrite(line) {
          return (logger.hooks?.streamWrite?.(line) ?? line).replace(/spl_[\w-]{43}/g, '[redacted]');
        },
      },
      serializers: {
        ...logger.serializers,
        // Fastify logs before onRequest, including for injected MCP calls.
        // Keep its standard fields and never log Authorization or the body.
        req(req: FastifyRequest) {
          return {
            method: req.method,
            url: s.config().server.logQueries ? req.url : logUrl(req.url),
            version: header(req, 'accept-version'),
            host: req.host,
            remoteAddress: req.ip,
            remotePort: req.socket?.remotePort,
          };
        },
      },
    },
    bodyLimit: s.config().server.maxBody,
    routerOptions: { maxParamLength: 10_000 },
    genReqId: () => randomUUID(),
    // Requests Node can't even parse (e.g. raw non-ASCII bytes in the URL) get the usual envelope.
    clientErrorHandler: (err, socket) => {
      if (!socket.writable) return socket.destroy(err);
      const body = JSON.stringify({ error: { code: 'invalid_request', message: 'Malformed HTTP request (percent-encode non-ASCII URLs)' } });
      socket.end(
        `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    },
  });
  const limiter = new RateLimiter();

  app.decorateRequest('auth', null);
  app.decorateRequest('via', null);

  app.addContentTypeParser(['text/markdown', 'text/plain'], { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.addHook('onRequest', async (req) => {
    // Keep an in-flight search private even if logging is enabled mid-request.
    if (!s.config().server.logQueries) privateRequests.add(req);
    if (req.url.length > MAX_URL) throw new ApiError(414, 'invalid_request', `URL is longer than ${MAX_URL} characters`);
    if (!isAuthed(req.url)) return;
    const mcp = req.url.split('?')[0] === '/mcp';
    if (mcp && !s.config().mcp.enabled) throw new ApiError(404, 'not_found', 'No such endpoint');
    const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
    if (!m) throw new ApiError(401, 'unauthorized', 'Missing bearer token');
    const found = s.config().tokensByHash.get(hashToken(m[1]!));
    if (!found) throw new ApiError(401, 'unauthorized', 'Invalid token');
    if (isExpired(found.token.expires)) throw new ApiError(401, 'unauthorized', 'Token expired');
    // An MCP request isn't counted itself: the REST calls its tools make are.
    const wait = mcp ? 0 : limiter.take(found.account);
    if (wait > 0) throw new ApiError(429, 'rate_limited', `Rate limit of ${found.account.rateLimit.spec} exceeded`, { retry_after: wait });
    req.auth = found;
    if (isInjected(req.headers[INJECT_HEADER])) {
      const via = req.headers[VIA_HEADER];
      if (typeof via === 'string') req.via = via;
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      if (err.code === 'rate_limited') reply.header('retry-after', String(err.details?.retry_after ?? 1));
      if (err.code === 'not_found' && err.status === 404 && !err.details) {
        const did_you_mean = suggestPaths(req, s);
        if (did_you_mean.length > 0) return sendError(reply, new ApiError(404, 'not_found', err.message, { did_you_mean }), req.id);
      }
      return sendError(reply, err, req.id);
    }
    const e = err as { code?: string; statusCode?: number; message: string };
    if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendError(reply, new ApiError(413, 'payload_too_large', 'Request body is too large'), req.id);
    }
    if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return sendError(reply, new ApiError(415, 'invalid_request', 'Unsupported Content-Type'), req.id);
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return sendError(reply, new ApiError(e.statusCode, 'invalid_request', e.message), req.id);
    }
    const hideQuery = privateRequests.has(req) || !s.config().server.logQueries;
    req.log.error(hideQuery && req.routeOptions.url === '/v1/search' ? privateSearchError(err, req) : err);
    return sendError(reply, new ApiError(500, 'internal', 'Internal error'), req.id);
  });

  app.setNotFoundHandler((req, reply) => sendError(reply, new ApiError(404, 'not_found', 'No such endpoint'), req.id));

  registerOpenApi(app);

  app.register(async (api) => routes(api, s));

  return app;
}

/** The OpenAPI document. It depends only on the routes, not on the config or the vault. */
export async function openApiDocument() {
  const app = buildServer({ config: () => ({ server: { maxBody: 1 } }) } as unknown as Services);
  await app.ready();
  const document = app.swagger();
  await app.close();
  return document;
}

function routes(app: FastifyInstance, s: Services) {
  app.get('/healthz', { schema: doc({ summary: 'Liveness check', tag: 'System', public: true }) }, async () => ({ ok: true, version }));

  app.get('/openapi.json', { schema: doc({ summary: 'This OpenAPI document', tag: 'System', public: true }) }, async () => app.swagger());

  app.get('/v1/me', { schema: doc({ summary: 'The calling account: root, effective grants, token, the MCP tools it sees and whether they fence note text', tag: 'System' }) }, async (req) => {
    const ctx = new Ctx(req, s);
    const a = ctx.account;
    const enabled = s.config().mcp.enabled;
    return {
      account: a.name,
      description: a.description ?? null,
      root: a.rootPath,
      // Hidden folders (no permissions) are left out: they look the same as missing ones.
      access: a.grants.filter((g) => g.permissions.length > 0),
      rate_limit: a.rateLimit.spec,
      token: { name: ctx.token.name, expires: ctx.token.expires ?? null },
      // The MCP tools this account sees on /mcp (none when MCP is off on the server), and whether
      // note text is fenced, so `spall mcp` (stdio) behaves the same.
      mcp: { enabled, tools: enabled ? visibleTools(a.grants, a.mcp).map((t) => t.name) : [], fenced: a.mcp.fence_untrusted,
        ...(s.embeddings && enabled ? { hybrid: true } : {}) },
    };
  });

  noteRoutes(app, s);
  folderRoutes(app, s);
  baseRoutes(app, s);
  searchRoutes(app, s);
  statsRoutes(app, s);
  graphRoutes(app, s);
  mcpRoutes(app, s);
  app.register(async (scope) => fileRoutes(scope, s));
}
