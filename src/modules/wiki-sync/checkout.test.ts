import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import simpleGit from "simple-git";
import { wikiGit, withCleanWikiCheckout, type WikiRepo } from "./git.ts";

import { config } from "../../config.ts";
import { clearOpenRouterCatalog } from "./piShared.ts";
import { runWikiSyncSession } from "./piSession.ts";

let repo: WikiRepo;
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), "wiki-checkout-"));
  const git = simpleGit(dir);
  repo = { dir, git };
  await git.init();
  await git.addConfig("user.name", "wiki test");
  await git.addConfig("user.email", "test@example.org");
  await git.raw(["commit", "--allow-empty", "--no-gpg-sign", "-m", "initial"]);
});
afterEach(() => rm(repo.dir, { recursive: true, force: true }));

test("failed pushes and uncommitted edits cannot leak into the next source", async () => {
  const head = await repo.git.revparse(["HEAD"]);
  await expect(withCleanWikiCheckout(repo, async () => {
    await writeFile(join(repo.dir, "page.md"), "new");
    await repo.git.add(["page.md"]);
    await repo.git.raw(["commit", "--no-gpg-sign", "-m", "unpublished"]);
    await writeFile(join(repo.dir, "extra.md"), "new");
    throw new Error("failed push");
  }, () => false)).rejects.toThrow("failed push");
  expect(await repo.git.revparse(["HEAD"])).toBe(head);
  expect((await repo.git.status()).isClean()).toBe(true);
});

test("pre-existing untracked files remain untouched", async () => {
  const path = join(repo.dir, "manual.md");
  await writeFile(path, "keep");
  await expect(withCleanWikiCheckout(repo, async () => {}, () => false)).rejects.toThrow("already has pending changes");
  expect(await Bun.file(path).text()).toBe("keep");
});

test("Pi blocks writes outside the checkout and rejects a truncated final turn after tool activity", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "wiki-agent-"));
  const forbidden = join(agentDir, "outside.md");
  const original = { dir: config.wikiSync.agentDir, url: config.openaiBaseUrl };
  config.wikiSync.agentDir = agentDir;
  config.openaiBaseUrl = "http://127.0.0.1:1/v1";
  clearOpenRouterCatalog();
  let calls = 0;
  let blocked = false;
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init?: RequestInit) => {
    const model = config.wikiSync.model;
    if (String(url).includes("/models")) {
      return Response.json({ data: [{ id: model, context_length: 128000, architecture: { input_modalities: ["image"] } }] });
    }
    const body = JSON.parse(String(init?.body));
    if (++calls === 2) blocked = body.messages.at(-1).content.includes("Write only Markdown within the wiki");
    const tool = { name: "write", arguments: JSON.stringify({ path: forbidden, content: "bad" }) };
    const choice = calls === 1
      ? { index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "tc1234567", type: "function", function: tool }] }, finish_reason: "tool_calls" }
      : { index: 0, delta: { role: "assistant", content: "Partial" }, finish_reason: "length" };
    const chunk = JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", model, choices: [choice] });
    return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch);
  try {
    await expect(runWikiSyncSession({ repo, prompt: "test", inboxDir: join(agentDir, "inbox"), wikiId: "test", runId: "1" }))
      .rejects.toThrow("failed to finish (length)");
    expect(blocked).toBe(true);
    expect(await Bun.file(forbidden).exists()).toBe(false);
  } finally {
    spy.mockRestore();
    clearOpenRouterCatalog();
    config.wikiSync.agentDir = original.dir;
    config.openaiBaseUrl = original.url;
    await rm(agentDir, { recursive: true, force: true });
  }
});


test("simple-git accepts the scoped HTTPS header without writing it to the clone", async () => {
  const url = "https://example.org/wiki.git";
  const git = wikiGit(repo.dir, url, "test-token");
  expect(await git.raw(["config", "--get-urlmatch", "http.extraHeader", url + "/info/refs"])).toContain("Authorization: Basic");
  expect((await repo.git.listConfig("local")).all).not.toHaveProperty(`http.${url}.extraheader`);
  expect(await Bun.file(join(repo.dir, ".git/config")).text()).not.toContain("Authorization");
});
