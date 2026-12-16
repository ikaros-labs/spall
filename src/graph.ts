import path from 'node:path';
import type { Frontmatter } from './markdown.js';
import { split } from './paths.js';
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
  /** Read access to a vault path, whether or not anything is there. */
  canRead: (segs: string[]) => boolean;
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
 * Links resolve as for `GET /v1/notes` (among readable entries). A link whose target can't be read
 * or is out of scope is dropped, and is not reported as unresolved either. Only links to nothing
 * are unresolved: wikilinks that match no file in the vault, and markdown links to a readable path
 * where there is no file.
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
  const unresolved = new Map<string, string>(); // lowercased key → id
  const tagNodes = new Set<string>();
  const linkEdges: GraphEdge[] = [];
  const tagEdges: GraphEdge[] = [];
  const byTarget = (a: GraphEdge, b: GraphEdge) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0);

  for (const e of noteList) {
    const source = toApi(e.path);
    const out = new Map<string, GraphEdge>();
    const addEdge = (target: string, count: number, embed: boolean) => {
      const had = out.get(target);
      if (had) {
        had.count += count;
        if (embed) had.embed = true;
      } else out.set(target, { source, target, kind: 'link', count, ...(embed ? { embed: true as const } : {}) });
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
      // Nothing readable: report it only when there is nothing there at all.
      if (!o.unresolved || first !== null) return;
      let id: string;
      if (l.kind === 'md') {
        const dir = parentOf(e.path);
        const joined = path.posix.normalize(dir === '' ? l.target : `${dir}/${l.target}`).normalize('NFC');
        if (joined.startsWith('..') || joined.startsWith('/') || !view.canRead(split(joined))) return;
        if (!under(joined, o.scope) || folderExcluded(joined)) return;
        id = toApi(joined);
      } else {
        id = l.target;
      }
      const key = id.normalize('NFC').toLowerCase();
      const known = unresolved.get(key);
      if (known === undefined) unresolved.set(key, id);
      addEdge(known ?? id, count, embed);
    });
    linkEdges.push(...[...out.values()].sort(byTarget));
    if (o.tags) {
      const ids = [...new Set((e.meta?.tags ?? []).map((tag) => `#${tag.toLowerCase()}`))].sort();
      for (const id of ids) {
        tagNodes.add(id);
        tagEdges.push({ source, target: id, kind: 'tag', count: 1 });
      }
    }
  }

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
  const unresolvedNodes: GraphNode[] = [...unresolved.values()].map((id) => ({ id, kind: 'unresolved' as const, title: id })).sort(byId);
  const tagNodeList: GraphNode[] = [...tagNodes].map((id) => ({ id, kind: 'tag' as const, title: id })).sort(byId);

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
