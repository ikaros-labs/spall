import { existsSync, lstatSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { AccountAccessSchema, compileAccess, parseExclude, tryPath as tryPathInto, type Access, type Perm } from './access.js';
import { ConfigError } from './errors.js';
import { TOOL_NAMES } from './mcp/names.js';
import { hasDotSegment, join } from './paths.js';
import { expiryTime } from './tokens.js';
import type { Entry } from './vault-index.js';

const RATE_RE = /^(\d+)\/(sec|min|hour)$/;
const SIZE_RE = /^(\d+)(b|kb|mb)?$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/;

/** Property types as Obsidian stores them in .obsidian/types.json. */
export const OBSIDIAN_TYPES = ['text', 'multitext', 'number', 'checkbox', 'date', 'datetime', 'aliases', 'tags'] as const;
export type ObsidianType = (typeof OBSIDIAN_TYPES)[number];

const RateSchema = z.string().regex(RATE_RE, 'expected e.g. "120/min" (unit: sec, min or hour)');
// The pattern alone lets 2027-13-45 through, which no date parser reads.
const DateSchema = z
  .string()
  .regex(DATE_RE, 'expected a date like 2027-10-01')
  .refine((s) => expiryTime(s) !== null, 'not a valid date');

const TokenSchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+$/, 'letters, digits, ".", "_" and "-" only'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'expected a hex SHA-256 hash'),
  created: DateSchema.optional(),
  expires: DateSchema.nullable().optional(),
});

const CounterName = z.string().regex(/^[a-z][a-z0-9_]*$/, 'lowercase letters, digits and "_" only (used as a metric label)');

const StatsSchema = z
  .strictObject({
    /** IANA time zone for day/week/month buckets. */
    timezone: z.string().default('UTC'),
    /** Named folder counters (vault-relative paths), e.g. `x_inbox: 3. Resources/X/inbox`. */
    folders: z.record(CounterName, z.string()).default({}),
    /** Named "notes by property value" counters, e.g. Reading List notes by Status. */
    properties: z.record(CounterName, z.strictObject({ folder: z.string(), property: z.string().min(1) })).default({}),
  })
  .prefault({});

/** Per-account MCP narrowing. It can only hide tools; the REST checks stay the security boundary. */
const AccountMcpSchema = z.strictObject({
  read_only: z.boolean().default(false),
  tools: z.array(z.enum(TOOL_NAMES)).optional(),
  fence_untrusted: z.boolean().optional(),
});

const AccountSchema = z.strictObject({
  description: z.string().optional(),
  ...AccountAccessSchema,
  rate_limit: RateSchema.optional(),
  mcp: AccountMcpSchema.optional(),
  tokens: z.array(TokenSchema).default([]),
});

const EmbeddingSchema = z.strictObject({
  url: z.string().url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const u = new URL(value);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash;
  }, 'expected an HTTP(S) base URL without credentials, query or fragment'),
  model: z.string().trim().min(1),
  cache: z.string().min(1),
  dimensions: z.number().int().min(1).max(65536).optional(),
  exclude: z.array(z.string()).default([]),
  api_key_env: z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/).optional(),
  query_prefix: z.string().max(4096).optional(),
  weak_below: z.number().min(-1).max(1).optional(),
});

export type EmbeddingConfig = Omit<z.output<typeof EmbeddingSchema>, 'exclude'> & { exclude: string[][] };

export const ConfigSchema = z.strictObject({
  version: z.literal(1),
  embeddings: EmbeddingSchema.optional(),
  server: z
    .strictObject({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(0).max(65535).default(8787),
      max_body: z.union([z.string().regex(SIZE_RE, 'expected e.g. "10mb"'), z.number().int().positive()]).default('10mb'),
      log_queries: z.boolean().default(true),
    })
    .prefault({}),
  vault: z.strictObject({
    path: z.string().min(1),
    trash: z.string().default('.trash'),
    follow_symlinks: z.boolean().default(false),
    exclude: z.array(z.string()).default([]),
    /** Overrides for property types (same names as Obsidian's .obsidian/types.json). */
    property_types: z.record(z.string(), z.enum(OBSIDIAN_TYPES)).default({}),
  }),
  audit: z.strictObject({ path: z.string().min(1) }).optional(),
  stats: StatsSchema,
  mcp: z
    .strictObject({
      enabled: z.boolean().default(true),
      /** Browser Origins allowed to call /mcp. Requests without an Origin (CLIs, agents) are always allowed. */
      allowed_origins: z.array(z.string()).default([]),
      /** Wrap note bodies in <untrusted-content> markers. */
      fence_untrusted: z.boolean().default(true),
    })
    .prefault({}),
  defaults: z.strictObject({ rate_limit: RateSchema.default('120/min') }).prefault({}),
  accounts: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i, 'letters, digits, "_" and "-" only'), AccountSchema).default({}),
});
export type RawConfig = z.output<typeof ConfigSchema>;

export interface TokenInfo {
  name: string;
  sha256: string;
  created?: string;
  expires?: string | null;
}

export interface RateLimit {
  limit: number;
  windowMs: number;
  spec: string;
}

export interface Account {
  name: string;
  description?: string;
  /** Root as written in the config ('' = vault root). */
  rootPath: string;
  root: string[];
  access: Access;
  /** Grants as written, for /me and the CLI. */
  grants: { path: string; permissions: Perm[] }[];
  rateLimit: RateLimit;
  /** Per-account MCP narrowing, with the server default for fencing filled in. */
  mcp: AccountMcp;
  tokens: TokenInfo[];
}

export interface AccountMcp {
  read_only: boolean;
  tools: string[] | null;
  fence_untrusted: boolean;
}

export const readable = (a: Account, e: Entry) => a.access.can(e.segs, 'read') && (!e.real || a.access.can(e.real, 'read'));

export interface McpConfig {
  enabled: boolean;
  allowedOrigins: string[];
  fenceUntrusted: boolean;
}

export interface Config {
  embeddings?: EmbeddingConfig;
  configPath: string;
  /** The schema-checked YAML this config was compiled from. */
  raw: RawConfig;
  server: { host: string; port: number; maxBody: number; logQueries: boolean };
  vaultPath: string;
  /** Vault-relative trash folder, or null when DELETE without `permanent` is disabled. */
  trash: string[] | null;
  followSymlinks: boolean;
  auditPath: string | null;
  propertyTypes: Record<string, ObsidianType>;
  stats: StatsConfig;
  mcp: McpConfig;
  accounts: Map<string, Account>;
  tokensByHash: Map<string, { account: Account; token: TokenInfo }>;
}

export interface StatsConfig {
  timezone: string;
  /** Vault-relative segments per counter name. */
  folders: { name: string; segs: string[] }[];
  properties: { name: string; segs: string[]; property: string }[];
}

function parseRate(spec: string): RateLimit {
  const [, n, unit] = RATE_RE.exec(spec)!;
  return { limit: Number(n), windowMs: { sec: 1000, min: 60_000, hour: 3_600_000 }[unit as 'sec' | 'min' | 'hour'], spec };
}

function parseSize(v: string | number): number {
  if (typeof v === 'number') return v;
  const [, n, unit = 'b'] = SIZE_RE.exec(v)!;
  return Number(n) * { b: 1, kb: 1024, mb: 1024 * 1024 }[unit.toLowerCase() as 'b' | 'kb' | 'mb'];
}

const isInside = (child: string, parent: string) => {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};

/** Resolves symlinks in the longest existing prefix of `p`. */
function realpathLoose(p: string): string {
  const abs = path.resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(realpathLoose(parent), path.basename(abs));
}

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Parses YAML text into plain data, not yet schema-checked. Throws ConfigError. */
function parseYaml(text: string): unknown {
  // Pretty errors include source lines, which may contain secrets.
  const doc = parseDocument(text, { prettyErrors: false, logLevel: 'silent' });
  if (doc.errors.length > 0) throw new ConfigError(doc.errors.map((e) => e.message));
  return doc.toJS() ?? {};
}

function checkSchema(data: unknown): RawConfig {
  const result = ConfigSchema.safeParse(data);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => i.path[0] === 'embeddings' ? `${i.path.join('.')}: invalid setting` : `${i.path.length ? i.path.join('.') : '(root)'}: ${i.message}`),
    );
  }
  return result.data;
}

/** Parses YAML text into a raw, schema-checked config. Throws ConfigError. */
export function parseConfigText(text: string): RawConfig {
  return checkSchema(parseYaml(text));
}

/**
 * Checks cross-field rules and builds the runtime config. Throws ConfigError. `runningVault` (on a
 * reload) is the canonical vault root the server runs on; it is used as is, not resolved again.
 */
export function compileConfig(raw: RawConfig, configPath: string, runningVault?: string): Config {
  const problems: string[] = [];
  const tryPath = (p: string, where: string) => tryPathInto(p, where, problems);

  const configAbs = realpathLoose(configPath);
  const vaultPathRaw = path.resolve(path.dirname(configAbs), raw.vault.path);
  let vaultPath = vaultPathRaw;
  if (runningVault !== undefined) {
    vaultPath = runningVault;
    if (isInside(configAbs, vaultPath)) problems.push('the config file must live outside the vault');
  } else if (!existsSync(vaultPathRaw) || !statSync(vaultPathRaw).isDirectory()) {
    problems.push(`vault.path: not a directory: ${vaultPathRaw}`);
  } else {
    vaultPath = realpathSync(vaultPathRaw);
    if (isInside(configAbs, vaultPath)) problems.push('the config file must live outside the vault');
  }

  let auditPath: string | null = null;
  if (raw.audit) {
    auditPath = realpathLoose(path.resolve(path.dirname(configAbs), raw.audit.path));
    if (isInside(auditPath, vaultPath)) problems.push('audit.path: the audit log must live outside the vault');
  }

  let trash: string[] | null = null;
  if (raw.vault.trash !== 'none') {
    trash = tryPath(raw.vault.trash, 'vault.trash');
    if (trash && trash.length === 0) problems.push('vault.trash: must be a folder inside the vault, or "none"');
  }

  const exclude = parseExclude(raw.vault.exclude, 'vault.exclude', problems);
  // A trash folder without a leading dot would otherwise be visible.
  if (trash && trash.length > 0 && !hasDotSegment(trash)) exclude.push(trash);

  if (!isTimeZone(raw.stats.timezone)) problems.push(`stats.timezone: unknown time zone "${raw.stats.timezone}"`);
  const stats: StatsConfig = { timezone: raw.stats.timezone, folders: [], properties: [] };
  for (const [name, p] of Object.entries(raw.stats.folders)) {
    const segs = tryPath(p, `stats.folders.${name}`);
    if (segs) stats.folders.push({ name, segs });
  }
  for (const [name, c] of Object.entries(raw.stats.properties)) {
    const segs = tryPath(c.folder, `stats.properties.${name}.folder`);
    if (segs) stats.properties.push({ name, segs, property: c.property });
  }

  const embeddings = raw.embeddings && compileEmbeddings(raw.embeddings, configAbs, vaultPath);
  const accounts = new Map<string, Account>();
  const tokensByHash = new Map<string, { account: Account; token: TokenInfo }>();

  for (const [name, a] of Object.entries(raw.accounts)) {
    const where = `accounts.${name}`;
    const compiled = compileAccess(a, exclude, where, problems);
    if (!compiled) continue;

    const account: Account = {
      name,
      description: a.description,
      rootPath: join(compiled.root),
      root: compiled.root,
      access: compiled.access,
      grants: compiled.grants,
      rateLimit: parseRate(a.rate_limit ?? raw.defaults.rate_limit),
      mcp: {
        read_only: a.mcp?.read_only ?? false,
        tools: a.mcp?.tools ?? null,
        fence_untrusted: a.mcp?.fence_untrusted ?? raw.mcp.fence_untrusted,
      },
      tokens: a.tokens,
    };
    accounts.set(name, account);

    const names = new Set<string>();
    for (const token of a.tokens) {
      if (names.has(token.name)) problems.push(`${where}.tokens: duplicate token name "${token.name}"`);
      names.add(token.name);
      const other = tokensByHash.get(token.sha256);
      if (other) problems.push(`${where}.tokens.${token.name}: same hash as ${other.account.name}.${other.token.name}`);
      tokensByHash.set(token.sha256, { account, token });
    }
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    configPath: configAbs,
    embeddings,
    raw,
    server: { host: raw.server.host, port: raw.server.port, maxBody: parseSize(raw.server.max_body), logQueries: raw.server.log_queries },
    vaultPath,
    trash,
    followSymlinks: raw.vault.follow_symlinks,
    auditPath,
    propertyTypes: raw.vault.property_types,
    stats,
    mcp: { enabled: raw.mcp.enabled, allowedOrigins: raw.mcp.allowed_origins, fenceUntrusted: raw.mcp.fence_untrusted },
    accounts,
    tokensByHash,
  };
}

function compileEmbeddings(raw: z.output<typeof EmbeddingSchema>, config: string, vault: string): EmbeddingConfig {
  const problems: string[] = [];
  const exclude = parseExclude(raw.exclude, 'embeddings.exclude', problems);
  if (problems.length) throw new ConfigError(['embeddings.exclude: invalid path']);
  const dir = path.resolve(path.dirname(config), raw.cache);
  let cache: string;
  try {
    cache = realpathLoose(dir);
    if (isInside(cache, vault) || isInside(vault, cache) || isInside(config, cache) ||
        (existsSync(dir) && !lstatSync(dir).isDirectory())) throw new Error();
  } catch {
    throw new ConfigError(['embeddings.cache: use a dedicated directory outside the vault']);
  }
  const qwen = /^qwen3-embedding(:|$)/i.test(raw.model);
  return {
    ...raw, cache, exclude,
    url: raw.url.replace(/\/+$/, '').replace(/\/embeddings$/, '') + '/embeddings',
    query_prefix: raw.query_prefix ?? (qwen ? 'Instruct: Given a question, retrieve relevant passages from personal notes in English or Russian\nQuery: ' : ''),
    weak_below: raw.weak_below ?? (qwen ? 0.45 : undefined),
  };
}

function readConfigText(configPath: string): string {
  try {
    return readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new ConfigError([`cannot read ${configPath}: ${(e as Error).message}`]);
  }
}

export function loadConfig(configPath: string): Config {
  return compileConfig(parseConfigText(readConfigText(configPath)), configPath);
}

/** Settings that only take effect after a restart: the listener, and what the vault and index were built with. */
function restartOnly(raw: RawConfig) {
  const { host, port, max_body } = raw.server;
  return { server: { host, port, max_body }, path: raw.vault.path, trash: raw.vault.trash, follow_symlinks: raw.vault.follow_symlinks };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Holds the current config and reloads it when the file changes (or on `reload()`). An invalid new
 * config is rejected and the previous one stays active. Restart-only settings keep their running
 * values; everything else (accounts, tokens, grants, …) is applied right away.
 */
export class ConfigManager {
  onReload?: () => void;
  private watchers: FSWatcher[] = [];
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private config: Config,
    private readonly log: { info(msg: string): void; error(msg: string): void } = console,
    /** The path the operator gave. It is read again at every reload: it may be a symlink that gets re-pointed. */
    private readonly sourcePath: string = config.configPath,
  ) {}

  static load(configPath: string, log?: ConstructorParameters<typeof ConfigManager>[1]): ConfigManager {
    return new ConfigManager(loadConfig(configPath), log, path.resolve(configPath));
  }

  get current(): Config {
    return this.config;
  }

  reload(): boolean {
    let next: Config;
    let pending: string | null = null;
    try {
      const data = parseYaml(readConfigText(this.sourcePath));
      const running = restartOnly(this.config.raw);
      let log_queries = this.config.server.logQueries;
      // What the file asks for, on its own: changed (or invalid) restart-only settings wait for a restart.
      try {
        const requested = checkSchema(data);
        log_queries = requested.server.log_queries;
        if (JSON.stringify(restartOnly(requested)) !== JSON.stringify(running)) pending = 'server or vault settings changed';
      } catch {
        // A bad port must not block redaction. A typo must not turn it off.
        if (isObject(data) && isObject(data.server) && typeof data.server.log_queries === 'boolean') log_queries = data.server.log_queries;
        pending = 'the file has invalid settings';
      }
      // Applied: the file with the running restart-only settings put back, before the schema check, so
      // an invalid pending value (a bad port) can't hold back a valid change (a revoked token).
      const { path: vaultPath, trash, follow_symlinks } = running;
      const server = { ...running.server, log_queries };
      const overlaid = isObject(data)
        ? { ...data, server, vault: { ...(isObject(data.vault) ? data.vault : {}), path: vaultPath, trash, follow_symlinks } }
        : data;
      try {
        next = compileConfig(checkSchema(overlaid), this.sourcePath, this.config.vaultPath);
      } catch (e) {
        // A bad provider configuration must never prevent revoking a grant or token.
        if (!isObject(overlaid) || !('embeddings' in overlaid)) throw e;
        const { embeddings: _, ...base } = overlaid;
        next = compileConfig(checkSchema(base), this.sourcePath, this.config.vaultPath);
        pending = null;
        this.log.error('Invalid embeddings configuration. Embeddings disabled, applying other settings');
      }
    } catch (e) {
      this.log.error(`Config reload failed, keeping the previous config. ${(e as Error).message}`);
      return false;
    }
    const moved = next.configPath !== this.config.configPath;
    this.config = next;
    this.onReload?.();
    if (pending) this.log.error(`Config reload: ${pending}. Listener, body limit, vault path, trash and symlinks keep their running values until a restart. Applied valid reloadable settings`);
    this.log.info(`Config reloaded (${next.accounts.size} accounts)`);
    // The new config is live whatever happens to the watch: a revocation must not depend on it.
    if (moved && this.watchers.length > 0) {
      try {
        this.watch();
      } catch (e) {
        this.log.error(`Config reloaded, but the file it now resolves to can't be watched (${(e as Error).message}); still watching the old location, reload with SIGHUP after further edits`);
      }
    }
    return true;
  }

  /**
   * Watches the folder of the config path as given and, when that is a symlink, the folder of the
   * file it points to: editors that replace the file and deploys that re-point the link are both
   * picked up. If a folder can't be watched this throws and the watchers already running stay.
   */
  watch(): void {
    const schedule = () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reload(), 200);
    };
    const files = new Set([this.sourcePath, this.config.configPath]);
    const next: FSWatcher[] = [];
    try {
      for (const dir of new Set([...files].map((f) => path.dirname(f)))) {
        next.push(
          watch(dir, (_event, name) => {
            // A change to the file itself, or anything in the folder that made the path resolve elsewhere.
            if ([...files].some((f) => path.dirname(f) === dir && path.basename(f) === name) || realpathLoose(this.sourcePath) !== this.config.configPath) schedule();
          }),
        );
      }
    } catch (e) {
      for (const w of next) w.close();
      throw e;
    }
    for (const w of this.watchers) w.close();
    this.watchers = next;
  }

  close(): void {
    for (const w of this.watchers) w.close();
    this.watchers = [];
    if (this.timer) clearTimeout(this.timer);
  }
}
