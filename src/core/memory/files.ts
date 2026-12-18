// Logical paths only. Never join a model-provided path to a filesystem directory.
import type { SpaceMemoryStore } from "../contracts.ts";
import { CORE_PROFILE_TITLE, MEMORY_LIMIT } from "../stores/index.ts";

export const ROOT = "/memory";
export const INDEX = ROOT + "/INDEX.md";
export const DIRECTORY_TITLE = "Server directory";
const fixed = new Map([
  ["Overview", ROOT + "/OVERVIEW.md"],
  [DIRECTORY_TITLE, ROOT + "/DIRECTORY.md"],
  ["Historical discussion index", ROOT + "/HISTORY.md"],
]);
const folders = new Map([
  ["workflows", "Workflow · "],
  ["decisions", "Decision · "],
  ["terminology", "Term · "],
  ["history", "History · "],
  ["conventions", ""],
]);

export function memoryPath(title: string): string {
  const rootFile = fixed.get(title);
  if (rootFile) return rootFile;
  const [folder, prefix] = [...folders].find(([, prefix]) => title.startsWith(prefix))!;
  const name = title.slice(prefix.length).replace(/[%/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, encodeURIComponent);
  return ROOT + "/" + folder + "/" + name + ".md";
}

// For new files accept only canonical, single-component names. Existing paths,
// including escaped legacy names, resolve by exact lookup in the current catalog.
export function newTitle(path: string): string | undefined {
  if (path === ROOT + "/OVERVIEW.md") return "Overview";
  if (path === ROOT + "/DIRECTORY.md") return DIRECTORY_TITLE;
  const match = /^\/memory\/([a-z]+)\/([^%/\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+)\.md$/u.exec(path);
  if (!match || !folders.has(match[1]) || match[1] === "history") return;
  const name = match[2];
  if (!name.trim() || name !== name.trim() || name === "." || name === "..") return;
  const title = folders.get(match[1])! + name;
  if (title !== CORE_PROFILE_TITLE && memoryPath(title) === path) return title;
}

export function catalog(titles: string[], directory: boolean) {
  return new Map([...titles, ...(directory ? [DIRECTORY_TITLE] : [])]
    .filter(t => t !== CORE_PROFILE_TITLE)
    .map(t => [memoryPath(t), t] as const));
}

export function indexMarkdown(files: Map<string, string>, max = Infinity, preferred: string[] = []) {
  const paths = new Set([...preferred.map(memoryPath).filter(p => files.has(p)), ...files.keys()]);
  const lines = ["# " + INDEX, [...folders.keys()].map(f => f + "/").join(" ")];
  let size = lines.join("\n").length;
  let shown = 0;
  for (const path of paths) {
    if (size + path.length + 48 > max) continue;
    lines.push("- " + path);
    size += path.length + 3;
    shown++;
  }
  if (shown < paths.size) lines.push(`… ${paths.size - shown} more. Use list or search.`);
  return lines.join("\n");
}

export function folderPath(value: string) {
  const path = value.replace(/\/$/, "");
  return path === ROOT || [...folders.keys()].some(f => path === ROOT + "/" + f) ? path : undefined;
}

export function browse(store: SpaceMemoryStore, key: string, folder: string, query: string, offset: number) {
  const directory = store.getServerContext(key);
  const files = catalog(store.listTitles(key), !!directory);
  const inScope = (path: string) => path.startsWith(folder + "/");
  const results: { path: string; snippet?: string }[] = [];
  if (query) {
    const directoryHit = directory?.toLowerCase().indexOf(query.toLowerCase()) ?? -1;
    if (folder === ROOT && directory && directoryHit >= 0) {
      const start = Math.max(0, directoryHit - 60);
      results.push({ path: memoryPath(DIRECTORY_TITLE), snippet: directory.slice(start, start + 180) });
    }
    for (const hit of store.search(key, query, MEMORY_LIMIT)) {
      const path = memoryPath(hit.title);
      if (!inScope(path) || !files.has(path)) continue;
      const at = Math.max(0, hit.content.toLowerCase().indexOf(query.toLowerCase()) - 60);
      results.push({ path, snippet: hit.content.slice(at, at + 180) });
    }
  } else {
    for (const path of [INDEX, ...files.keys()].filter(inScope).sort()) results.push({ path });
  }
  const page = results.slice(offset, offset + 12);
  return {
    folders: !query && folder === ROOT ? [...folders.keys()].map(f => ROOT + "/" + f + "/") : undefined,
    results: page, total: results.length,
    nextOffset: offset + page.length < results.length ? offset + page.length : null,
  };
}
