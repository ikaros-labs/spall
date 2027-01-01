import { findHeadings, scanLines } from '../markdown.js';
import { snippetOf, type Hit } from './index.js';

export interface Passage {
  text: string;
  heading: string | null;
}

/** Greedy cuts in Unicode code points. A heading or blank line near the end of
 * the window is preferable to a cut in the middle of a sentence. */
export function passages(body: string): Passage[] {
  const text = body.trim();
  const chars = [...text];
  if (chars.length <= 1200) return [{ text, heading: null }];
  const lines = scanLines(text);
  let offset = 0, point = 0;
  const headings = findHeadings(lines).map((h) => {
    const start = lines[h.line]!.start;
    point += [...text.slice(offset, start)].length;
    offset = start;
    return { point, level: h.level, heading: h.chain.join(' > ') };
  });
  const result: Passage[] = [];
  let i = 0, inherited: string | null = null;
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + 1200, chars.length);
    while (i < headings.length && headings[i]!.point <= start) inherited = headings[i++]!.heading;
    let cut = false;
    for (let j = i; j < headings.length && headings[j]!.point <= end; j++) {
      const h = headings[j]!;
      if (h.level <= 2 && h.point >= start + 600) {
        end = h.point;
        cut = true;
        break;
      }
    }
    if (!cut && end < chars.length) {
      for (let j = end - 1; j >= start + 900; j--) {
        if (chars[j] === '\n' && chars[j - 1] === '\n') {
          end = j + 1;
          break;
        }
      }
    }
    const part = chars.slice(start, end).join('').trim();
    if (part) result.push({ text: part, heading: inherited });
    start = end;
  }
  return result;
}

export function similarity(a: Float32Array, b: Float32Array) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}

export interface Neighbour {
  entry: Hit['entry'];
  passage: Passage;
  cosine: number;
}

const byPath = (a: Hit['entry'], b: Hit['entry']) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/** Rank the two lists independently. A missing rank contributes nothing. */
export function fuse(words: Hit[], neighbours: Neighbour[], weakBelow?: number): Hit[] {
  const weight = (i: number) => 1000 / (11 + i);
  const hits = new Map<string, Hit & { rank: number }>();
  words.forEach((h, i) => hits.set(h.entry.path, { ...h, match: 'keyword', score: weight(i), rank: i }));
  neighbours.sort((a, b) => b.cosine - a.cosine || byPath(a.entry, b.entry));
  neighbours.slice(0, 20).forEach(({ entry, passage, cosine }, i) => {
    const word = hits.get(entry.path);
    const matched = word?.matched ?? [];
    hits.set(entry.path, {
      entry, matched, match: word ? 'both' : 'meaning', rank: word?.rank ?? Infinity,
      score: (word?.score ?? 0) + weight(i),
      weak: weakBelow !== undefined && cosine < weakBelow ? true : undefined,
      snippet() {
        const s = snippetOf(passage.text, new Set(matched));
        return { text: s.text, heading: s.heading ?? passage.heading };
      },
    });
  });
  return [...hits.values()].sort((a, b) => b.score - a.score || a.rank - b.rank || byPath(a.entry, b.entry));
}
