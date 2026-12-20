import { afterEach, expect, test } from "bun:test";
import { inspectImageEntry } from "./tools.ts";
import type { ImageAttachmentInput } from "../pendingSink.ts";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

test("inspect_image separates usable proxies from PDFs, oversized files, non-images and dead links", async () => {
  const base = "https://cdn.discordapp.com/synthetic/";
  const live = ["https://images-ext-1.discordapp.net/test/a", "https://images-ext-2.discordapp.net/test/b.png"];
  const pushed: ImageAttachmentInput[] = [];
  const ctx = { images: { push: (items: ImageAttachmentInput[]) => pushed.push(...items) } } as never;
  let requests = 0;
  globalThis.fetch = (async (url: string) => {
    requests++;
    const type = url.endsWith("b.png") ? "application/octet-stream" : url.endsWith("file") ? "application/pdf"
      : url.endsWith("fake.png") ? "text/html" : "image/png";
    return new Response(null, {
      status: url.endsWith("dead") ? 404 : 200,
      headers: { "content-type": type, "content-length": url.endsWith("huge") ? "22000000" : "20" },
    });
  }) as unknown as typeof fetch;
  const bad = await inspectImageEntry.execute({ image_urls: [base.replace("https:", "http:") + "a.png"] }, ctx);
  expect(bad.content).toContain("Rejected");
  expect(requests).toBe(0);
  const links = ["report.PDF?test=1", "file", "huge", "fake.png", "dead"].map(s => base + s);
  const { content } = await inspectImageEntry.execute({ image_urls: [...live, ...links] }, ctx);
  expect(pushed).toEqual(live);
  expect(content).toContain("read_pdf");
  expect(content).toContain("render_pages");
  for (const link of links) expect(content).toContain(link);
});

test("inspect_image reports PDFs found on messages that have no usable images", async () => {
  const ctx = {
    discord: {
      fetchMessageImageUrls: async () => [],
      fetchMessageAttachments: async () => [{ name: "synthetic.pdf" }],
    },
    images: { push: () => { throw Error("unexpected image"); } },
  } as never;
  const { content } = await inspectImageEntry.execute({ messages: [{ channel_id: "c", message_id: "m" }] }, ctx);
  expect(content).toContain("synthetic.pdf");
  expect(content).toContain("read_pdf");
  expect(content).toContain("render_pages");
});

test("inspect_image attaches the first six live images and lists all four omitted URLs", async () => {
  const urls = Array.from({ length: 10 }, (_, i) => `https://cdn.discordapp.com/${i}.png`);
  const pushed: ImageAttachmentInput[] = [];
  const ctx = { images: { push: (items: ImageAttachmentInput[]) => pushed.push(...items) } } as never;
  globalThis.fetch = (async () => new Response(null, {
    headers: { "content-type": "IMAGE/PNG; charset=binary" },
  })) as unknown as typeof fetch;
  const { content } = await inspectImageEntry.execute({ image_urls: urls }, ctx);
  expect(pushed).toEqual(urls.slice(0, 6));
  expect(content).toContain("6 image(s) attached");
  expect(content).toContain("4 image(s) omitted");
  for (const url of urls.slice(6)) expect(content).toContain(url);
  expect(content).not.toContain("Do not call");
});

test("inspect_image rejects unsupported MIME types even with a PNG extension", async () => {
  const pushed: ImageAttachmentInput[] = [];
  const ctx = { images: { push: (items: ImageAttachmentInput[]) => pushed.push(...items) } } as never;
  for (const type of ["image/svg+xml; charset=utf-8", "image/heic", "image/tiff"]) {
    globalThis.fetch = (async () => new Response(null, { headers: { "content-type": type } })) as unknown as typeof fetch;
    const { content } = await inspectImageEntry.execute({ image_urls: ["https://cdn.discordapp.com/fake.png"] }, ctx);
    expect(content).toContain("Unsupported image format");
    expect(content).toContain("PNG");
  }
  expect(pushed).toEqual([]);
});

test("inspect_image surfaces PDFs alongside usable message images", async () => {
  const image = "https://cdn.discordapp.com/test.jpg";
  const pushed: ImageAttachmentInput[] = [];
  const ctx = {
    discord: {
      fetchMessageImageUrls: async () => [image],
      fetchMessageAttachments: async () => [{ name: "test.jpg" }, { name: "mixed.pdf" }],
    },
    images: { push: (items: ImageAttachmentInput[]) => pushed.push(...items) },
  } as never;
  globalThis.fetch = (async () => new Response(null, { headers: { "content-type": "image/jpeg" } })) as unknown as typeof fetch;
  const { content } = await inspectImageEntry.execute({ messages: [{ channel_id: "c", message_id: "m" }] }, ctx);
  expect(content).toContain("mixed.pdf (channel_id: c, message_id: m)");
  expect(content).toContain("read_pdf");
  expect(pushed).toEqual([image]);
});
