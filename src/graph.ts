import path from "node:path";
import { extractMarkdownLinks, extractWikiLinks, noteStem, normalizeNoteTarget } from "./markdown.js";
import type { NoteRecord } from "./search.js";

export type GraphNode = {
  path: string;
  title: string;
  tags: string[];
  outDegree: number;
  inDegree: number;
};

export type GraphEdge = {
  source: string;
  target: string;
  rawTarget: string;
  kind: "wiki" | "markdown";
  unresolved: boolean;
  line: number;
};

export type VaultGraph = {
  nodes: GraphNode[];
  edges: GraphEdge[];
  byPath: Map<string, GraphNode>;
};

export function buildGraph(notes: NoteRecord[]): VaultGraph {
  const resolver = createResolver(notes);
  const edges: GraphEdge[] = [];
  for (const note of notes) {
    for (const link of extractWikiLinks(note.content)) {
      const target = resolver(link.target);
      edges.push({
        source: note.path,
        target: target ?? link.target,
        rawTarget: link.target,
        kind: "wiki",
        unresolved: !target,
        line: link.line,
      });
    }
    for (const link of extractMarkdownLinks(note.content)) {
      const target = resolver(link.target);
      edges.push({
        source: note.path,
        target: target ?? link.target,
        rawTarget: link.target,
        kind: "markdown",
        unresolved: !target,
        line: link.line,
      });
    }
  }
  const outCounts = countBy(edges.filter((e) => !e.unresolved), (edge) => edge.source);
  const inCounts = countBy(edges.filter((e) => !e.unresolved), (edge) => edge.target);
  const nodes = notes.map((note) => ({
    path: note.path,
    title: note.title,
    tags: note.tags,
    outDegree: outCounts.get(note.path) ?? 0,
    inDegree: inCounts.get(note.path) ?? 0,
  }));
  return { nodes, edges, byPath: new Map(nodes.map((node) => [node.path, node])) };
}

export function backlinks(graph: VaultGraph, targetPath: string): GraphEdge[] {
  const target = resolveGraphPath(graph, targetPath);
  if (!target) return [];
  return graph.edges.filter((edge) => !edge.unresolved && edge.target === target.path);
}

export function outgoing(graph: VaultGraph, sourcePath: string): GraphEdge[] {
  const source = resolveGraphPath(graph, sourcePath);
  if (!source) return [];
  return graph.edges.filter((edge) => !edge.unresolved && edge.source === source.path);
}

export function traverseGraph(
  graph: VaultGraph,
  startPath: string,
  options: { depth: number; direction: "forward" | "backward" | "both"; limit: number },
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const start = resolveGraphPath(graph, startPath);
  if (!start) return { nodes: [], edges: [] };
  const seen = new Set<string>([start.path]);
  const edgeSeen = new Set<string>();
  const queue: Array<{ path: string; depth: number }> = [{ path: start.path, depth: 0 }];
  const resultEdges: GraphEdge[] = [];
  while (queue.length > 0 && seen.size < options.limit) {
    const current = queue.shift();
    if (!current || current.depth >= options.depth) continue;
    const edges = graph.edges.filter((edge) => {
      if (edge.unresolved) return false;
      if (options.direction === "forward") return edge.source === current.path;
      if (options.direction === "backward") return edge.target === current.path;
      return edge.source === current.path || edge.target === current.path;
    });
    for (const edge of edges) {
      const key = `${edge.source}->${edge.target}:${edge.line}`;
      if (!edgeSeen.has(key)) {
        edgeSeen.add(key);
        resultEdges.push(edge);
      }
      const next = edge.source === current.path ? edge.target : edge.source;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push({ path: next, depth: current.depth + 1 });
      }
      if (seen.size >= options.limit) break;
    }
  }
  return {
    nodes: [...seen].map((nodePath) => graph.byPath.get(nodePath)).filter((node): node is GraphNode => Boolean(node)),
    edges: resultEdges,
  };
}

export function shortestPath(
  graph: VaultGraph,
  fromPath: string,
  toPath: string,
  options: { maxDepth: number; direction: "forward" | "backward" | "both" },
): { path: string[]; edges: GraphEdge[] } | null {
  const from = resolveGraphPath(graph, fromPath);
  const to = resolveGraphPath(graph, toPath);
  if (!from || !to) return null;
  const queue: Array<{ path: string; route: string[]; edges: GraphEdge[] }> = [{ path: from.path, route: [from.path], edges: [] }];
  const seen = new Set<string>([from.path]);
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    if (current.path === to.path) return { path: current.route, edges: current.edges };
    if (current.route.length - 1 >= options.maxDepth) continue;
    const edges = graph.edges.filter((edge) => {
      if (edge.unresolved) return false;
      if (options.direction === "forward") return edge.source === current.path;
      if (options.direction === "backward") return edge.target === current.path;
      return edge.source === current.path || edge.target === current.path;
    });
    for (const edge of edges) {
      const next = edge.source === current.path ? edge.target : edge.source;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push({ path: next, route: [...current.route, next], edges: [...current.edges, edge] });
    }
  }
  return null;
}

export function resolveGraphPath(graph: VaultGraph, input: string): GraphNode | null {
  const clean = normalizeNoteTarget(input);
  const candidates = [
    clean,
    clean.endsWith(".md") ? clean : `${clean}.md`,
    path.posix.basename(clean),
    `${path.posix.basename(clean)}.md`,
  ];
  for (const candidate of candidates) {
    const direct = graph.byPath.get(candidate);
    if (direct) return direct;
  }
  const stem = path.posix.basename(clean).replace(/\.md$/i, "").toLowerCase();
  const found = [...graph.byPath.values()].find((node) => noteStem(node.path).toLowerCase() === stem);
  return found ?? null;
}

export function createResolver(notes: NoteRecord[]): (target: string) => string | null {
  const byPath = new Map<string, string>();
  const byStem = new Map<string, string[]>();
  for (const note of notes) {
    byPath.set(note.path.toLowerCase(), note.path);
    byPath.set(note.path.replace(/\.md$/i, "").toLowerCase(), note.path);
    byPath.set(path.posix.basename(note.path).toLowerCase(), note.path);
    const stem = noteStem(note.path).toLowerCase();
    const list = byStem.get(stem) ?? [];
    list.push(note.path);
    byStem.set(stem, list);
  }
  return (target: string) => {
    const clean = normalizeNoteTarget(target).toLowerCase();
    const direct = byPath.get(clean) ?? byPath.get(`${clean}.md`);
    if (direct) return direct;
    const stem = path.posix.basename(clean).replace(/\.md$/i, "");
    const matches = byStem.get(stem);
    return matches?.length === 1 ? matches[0] : null;
  };
}

function countBy<T>(items: T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}
