import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import type { ConfigManager } from './config.js';
import { EngineCache, PropertyTypes } from './bases/engine.js';
import { buildServer } from './http/server.js';
import type { Services } from './http/context.js';
import { Embeddings } from './search/embeddings.js';
import { SearchIndex } from './search/index.js';
import { AuditLog, Vault } from './vault.js';
import { VaultIndex } from './vault-index.js';

export interface App {
  server: FastifyInstance;
  index: VaultIndex;
  vault: Vault;
  search: SearchIndex;
  close(): Promise<void>;
}

/** Indexes the vault and builds the HTTP server. `watch` starts the filesystem watcher. */
export async function createApp(
  configs: ConfigManager,
  opts: { watch?: boolean; logger?: FastifyServerOptions['logger'] } = {},
): Promise<App> {
  const cfg = configs.current;
  const index = new VaultIndex(cfg.vaultPath, { followSymlinks: cfg.followSymlinks });
  const vault = new Vault(cfg.vaultPath, index, { followSymlinks: cfg.followSymlinks, trash: cfg.trash });
  // Undo overwrites a crash or a failing disk left half-done, before anything reads the vault.
  const restored = await vault.recover();
  await index.build();
  if (opts.watch) await index.watch((e) => server.log.error(e));
  const search = new SearchIndex(index, (e) => vault.read(e.real ?? e.segs));
  const services: Services = {
    config: () => configs.current, index, vault, audit: new AuditLog(() => configs.current.auditPath),
    propertyTypes: new PropertyTypes(cfg.vaultPath, () => configs.current.propertyTypes),
    engineCache: new EngineCache(), search,
  };
  const server = buildServer(services, { logger: opts.logger });
  let stopping = Promise.resolve();
  configs.onReload = () => {
    const options = configs.current.embeddings;
    const old = services.embeddings;
    if (JSON.stringify(options) !== JSON.stringify(old?.options)) {
      if (old) stopping = Promise.all([stopping, old.close()]).then(() => {});
      services.embeddings = options && new Embeddings(options, services, server.log);
    }
    // Let the previous cache writer finish before starting a replacement. The
    // initial reconciliation also covers any changes during that handover.
    const active = services.embeddings;
    index.onChange = undefined;
    if (active) void stopping.then(() => {
      if (services.embeddings !== active) return;
      index.onChange = () => active.schedule();
      active.schedule(0);
    });
  };
  configs.onReload();
  if (restored.length > 0) server.log.warn(`Restored the previous content of ${restored.length} file(s) after an interrupted write: ${restored.join(', ')}`);
  // Warm the search index in the background; queries wait for it if it's not done yet.
  search.sync().catch((e) => server.log.error(e));
  return {
    server,
    index,
    vault,
    search,
    async close() {
      configs.onReload = index.onChange = undefined;
      await Promise.all([stopping, services.embeddings?.close()]);
      await server.close();
      await index.close();
    },
  };
}
