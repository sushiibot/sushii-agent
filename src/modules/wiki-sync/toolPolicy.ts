import { lstat, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/** Explicit paths only. Pi also expands @, ~, file URLs and Unicode spaces before use. */
export async function checkWikiPath(repo: string, inbox: string, tool: string, path: unknown): Promise<boolean> {
  if (typeof path !== "string" || /^(@|~|file:)/i.test(path) || /[\u0000\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(path)) return false;
  const target = resolve(repo, path);
  const writing = tool === "write" || tool === "edit";
  const roots = writing ? [resolve(repo)] : [resolve(repo), resolve(inbox)];
  const root = roots.find((r) => target === r || target.startsWith(r + sep));
  if (!root) return false;
  // Reject metadata and symlinks at every level, including dangling links and parents of new files.
  const components = target.slice(root.length + 1).split(sep);
  if (components.some((part) => part.startsWith("."))) return false;
  if (writing && components.at(-1)?.toLowerCase() === "agents.md") return false;
  if (writing && !/\.md$/i.test(target)) return false;
  let current = root;
  for (const part of components) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return false;
    } catch (error) {
      // A missing read path must fail closed: Pi otherwise tries alternate spellings.
      return tool === "write" && (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return true;
}

/** Allow only root maintainer guidance, with no automatic discovery above the checkout. */
export async function wikiContext(repo: string) {
  const path = resolve(repo, "AGENTS.md");
  if (!(await checkWikiPath(repo, repo, "read", path))) return [];
  return [{ path, content: await readFile(path, "utf8") }];
}

export function wikiToolPolicy(repo: string, inbox: string): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async ({ toolName, input }) => {
      if (toolName === "commit_and_push" || toolName === "embed_attachment") return;
      const args = input as Record<string, unknown>;
      // Pi's ripgrep uses --hidden and would otherwise search .git/config and reflogs.
      if (toolName === "grep") args.glob = "*.md";
      if (!(await checkWikiPath(repo, inbox, toolName, args.path ?? "."))) {
        return { block: true, reason: "Read only the wiki and current inbox. Write only Markdown within the wiki. Hidden paths and symlinks are unavailable." };
      }
    });
  };
}
