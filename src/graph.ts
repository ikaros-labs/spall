import type { Frontmatter } from './markdown.js';
import { entryName, type Entry, type VaultIndex } from './vault-index.js';

/** What a graph is built from. Folder paths are vault-relative; tags lowercase, without `#`. */
export interface GraphOptions {
  /** Only notes (and attachments) under this folder; `''` is the whole vault. */
  scope: string;
  includeFolders: string[];
  excludeFolders: string[];
  includeTags: string[];
  excludeTags: string[];
  attachments: boolean;
  unresolved: boolean;
  tags: boolean;
}

/** How the graph sees the account: what it can read, and its paths as the API shows them. */
export interface GraphView {
  visible: (e: Entry) => boolean;
  toApi: (vaultPath: string) => string;
}

export type GraphNode =
  | {
      id: string;
      kind: 'note';
      title: string;
      folder: string;
      tags: string[];
      mtime: string;
      ctime: string;
      words: number;
      aliases: string[];
    }
  | { id: string; kind: 'attachment'; title: string; folder: string; mtime: string; ctime: string }
  | { id: string; kind: 'unresolved'; title: string }
  | { id: string; kind: 'tag'; title: string };

export interface GraphEdge {
  source: string;
  target: string;
  kind: 'link' | 'tag';
  count: number;
  embed?: true;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats: { notes: number; edges: number; attachments: number; unresolved: number; tags: number };
}

/** Case-insensitive order, ties broken by the exact string, so it is total and stable. */
const byLower = (a: string, b: string) => {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};
const under = (p: string, folder: string) => folder === '' || p.startsWith(`${folder}/`);
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const iso = (ms: number) => new Date(ms).toISOString();
/** `ml` covers `ml` and nested tags such as `ml/x`. */
const tagMatches = (tag: string, filter: string) => tag === filter || tag.startsWith(`${filter}/`);

/** Frontmatter `created` when it is a date, else the file's birth time (mtime where there is none). */
function ctimeOf(e: Entry): number {
  const v = e.meta?.frontmatter?.created;
  if (typeof v === 'string' || v instanceof Date) {
    const ms = v instanceof Date ? v.getTime() : Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return e.created;
}

function aliasesOf(fm: Frontmatter | null | undefined): string[] {
  const v = fm?.aliases ?? fm?.alias;
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : [];
  return list.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.trim());
}

/**
 * The note → link graph the account can read, built from the in-memory index only (no disk reads).
 *
 * Links resolve as for `GET /v1/notes` (among readable entries). A link to a readable note that is
 * filtered out is dropped. A link that resolves to nothing the account can read is unresolved,
 * named by its link text alone: a link to a hidden note and a link to nothing look the same.
 */
export function buildGraph(index: VaultIndex, view: GraphView, o: GraphOptions): Graph {
  // Access checks and path mapping repeat for the same entries (every link to a note checks it
  // again): remember them for this build.
  const seen = new Map<Entry, boolean>();
  const visible = (e: Entry) => {
    let v = seen.get(e);
    if (v === undefined) seen.set(e, (v = view.visible(e)));
    return v;
  };
  const apiPaths = new Map<string, string>();
  const toApi = (p: string) => {
    let v = apiPaths.get(p);
    if (v === undefined) apiPaths.set(p, (v = view.toApi(p)));
    return v;
  };
  const byPath = (a: Entry, b: Entry) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const lowerTags = (e: Entry) => (e.meta?.tags ?? []).map((t) => t.toLowerCase());
  const folderExcluded = (p: string) => o.excludeFolders.some((f) => under(p, f));
  const inScope = (e: Entry) => under(e.path, o.scope) && visible(e) && !folderExcluded(e.path);

  const notes = new Map<string, Entry>();
  for (const e of index.notes()) {
    if (!inScope(e)) continue;
    const tags = lowerTags(e);
    if (o.excludeTags.some((f) => tags.some((t) => tagMatches(t, f)))) continue;
    const included =
      (o.includeFolders.length === 0 && o.includeTags.length === 0) ||
      o.includeFolders.some((f) => under(e.path, f)) ||
      o.includeTags.some((f) => tags.some((t) => tagMatches(t, f)));
    if (included) notes.set(e.path, e);
  }
  // Sorted by path, and each note's edges by target, so the output (and its ETag) is stable.
  const noteList = [...notes.values()].sort(byPath);

  const attachments = new Map<string, Entry>();
  const unresolved = new Map<string, { id: string; title: string }>(); // lowercased link text → node
  const tagNodes = new Map<string, string>(); // lowercased tag → id
  const perNote: GraphEdge[][] = [];
  const unresolvedEdges: GraphEdge[] = [];
  const tagEdges: GraphEdge[] = [];
  const byTarget = (a: GraphEdge, b: GraphEdge) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0);

  for (const e of noteList) {
    const source = toApi(e.path);
    const out = new Map<string, GraphEdge>();
    const addEdge = (target: string, count: number, embed: boolean, isUnresolved = false) => {
      // An unresolved link's text can equal a note's id: keep the two edges apart.
      const key = isUnresolved ? `\u0000${target}` : target;
      const had = out.get(key);
      if (had) {
        had.count += count;
        if (embed) had.embed = true;
        return;
      }
      const edge: GraphEdge = { source, target, kind: 'link', count, ...(embed ? { embed: true as const } : {}) };
      out.set(key, edge);
      if (isUnresolved) unresolvedEdges.push(edge);
    };
    const links = e.meta?.links ?? [];
    const anywhere = index.linkTargets(e);
    links.forEach((l, i) => {
      const count = l.count ?? 1;
      const embed = l.embed ?? false;
      const first = anywhere[i] ?? null;
      const t = first === null ? null : visible(first) ? first : index.resolveLink(l, e.path, visible);
      if (t) {
        if (t.path === e.path) return;
        if (notes.has(t.path)) addEdge(toApi(t.path), count, embed);
        else if (o.attachments && t.kind === 'file' && inScope(t)) {
          attachments.set(t.path, t);
          addEdge(toApi(t.path), count, embed);
        }
        return;
      }
      // Nothing the account can read. Whether something it can't read is there must not show, so
      // a link to a hidden note and a link to nothing are the same node, named by the link text.
      if (!o.unresolved) return;
      const id = l.target;
      const key = id.normalize('NFC').toLowerCase();
      let node = unresolved.get(key);
      if (node === undefined) unresolved.set(key, (node = { id, title: id }));
      addEdge(node.id, count, embed, true);
    });
    perNote.push([...out.values()]);
    if (o.tags) {
      // One node per tag in any case, named as the first note (by path) in the graph writes it.
      const ids = new Set<string>();
      for (const tag of e.meta?.tags ?? []) {
        const key = tag.normalize('NFC').toLowerCase();
        let id = tagNodes.get(key);
        if (id === undefined) tagNodes.set(key, (id = `#${tag}`));
        ids.add(id);
      }
      for (const id of [...ids].sort(byLower)) tagEdges.push({ source, target: id, kind: 'tag', count: 1 });
    }
  }

  // An unresolved id that is also a note's or attachment's id (a markdown link written from the
  // vault root, say) becomes `unresolved:<text>`. Only nodes in the graph decide this.
  const taken = new Set([...notes.keys(), ...attachments.keys()].map(toApi));
  const renamed = new Map<string, string>();
  for (const node of unresolved.values()) {
    if (!taken.has(node.id)) continue;
    let alt = `unresolved:${node.id}`;
    while (taken.has(alt)) alt = `unresolved:${alt}`;
    renamed.set(node.id, alt);
    node.id = alt;
  }
  for (const edge of unresolvedEdges) edge.target = renamed.get(edge.target) ?? edge.target;
  const linkEdges = perNote.flatMap((edges) => edges.sort(byTarget));

  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const noteNodes: GraphNode[] = noteList.map((e) => ({
    id: toApi(e.path),
    kind: 'note' as const,
    title: entryName(e),
    folder: toApi(parentOf(e.path)),
    tags: (e.meta?.tags ?? []).map((t) => `#${t}`),
    mtime: iso(e.modified),
    ctime: iso(ctimeOf(e)),
    words: e.meta?.words ?? 0,
    aliases: aliasesOf(e.meta?.frontmatter),
  }));
  const attachmentNodes: GraphNode[] = [...attachments.values()]
    .map((e) => ({
      id: toApi(e.path),
      kind: 'attachment' as const,
      title: entryName(e),
      folder: toApi(parentOf(e.path)),
      mtime: iso(e.modified),
      ctime: iso(e.created),
    }))
    .sort(byId);
  const unresolvedNodes: GraphNode[] = [...unresolved.values()]
    .map(({ id, title }) => ({ id, kind: 'unresolved' as const, title }))
    .sort(byId);
  const tagNodeList: GraphNode[] = [...tagNodes.values()].map((id) => ({ id, kind: 'tag' as const, title: id })).sort((a, b) => byLower(a.id, b.id));

  const edgeList = [...linkEdges, ...tagEdges];
  return {
    nodes: [...noteNodes, ...attachmentNodes, ...unresolvedNodes, ...tagNodeList],
    edges: edgeList,
    stats: {
      notes: noteNodes.length,
      edges: edgeList.length,
      attachments: attachmentNodes.length,
      unresolved: unresolvedNodes.length,
      tags: tagNodeList.length,
    },
  };
}
