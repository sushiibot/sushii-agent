import { BlockList, isIP } from "node:net";
import { isDiscordCdnUrl, isPdf } from "./attachmentUrls.ts";

export const MAX_PDF_BYTES = 25 * 1024 * 1024;

const blocked = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "168.63.129.16/32",
]) {
  const [address, bits] = cidr.split("/");
  blocked.addSubnet(address, Number(bits));
}
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blocked.check(address);
  return isIP(address) === 6 && globalIPv6.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export class PdfError extends Error {}
class PdfBlockedError extends PdfError {}

function downloadSignal(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export function validatePublicUrl(url: URL): string {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      /(^|\.)(localhost|local|internal)$/i.test(host)) {
    throw new PdfBlockedError("Only public HTTP(S) URLs are allowed.");
  }
  if (isIP(host) && !publicAddress(host)) throw new PdfBlockedError("Private or reserved PDF address blocked.");
  return host;
}

async function publicFetch(url: URL, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted();
  const host = validatePublicUrl(url);
  const init = { redirect: "manual" as const, signal };
  if (isDiscordCdnUrl(url.href) || isIP(host)) return fetch(url.href, init);

  // Pin the connection to the validated address. A second DNS lookup at connect
  // time could otherwise return a private address after passing the check.
  const answers = await Promise.race([
    Bun.dns.lookup(host),
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  ]);
  if (!answers.length) throw new PdfError("Could not resolve the PDF address.");
  if (answers.some(({ address }) => !publicAddress(address))) {
    throw new PdfBlockedError("Private or reserved PDF address blocked.");
  }
  const { address, family } = answers.find((a) => a.family === 4) ?? answers[0];
  const target = new URL(url);
  target.hostname = family === 6 ? `[${address}]` : address;
  return fetch(target.href, { ...init, headers: { Host: url.host }, tls: { serverName: host }, keepalive: false });
}

export async function readLimitedBytes(response: Response, limit: number): Promise<Buffer> {
  const tooLarge = () => new PdfError(`Download exceeds the ${limit / 1024 / 1024} MB limit.`);
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > limit) throw tooLarge();
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, size);
}

export async function fetchPublicResponse(value: string, signal: AbortSignal) {
  let url = new URL(value);

  for (let hop = 0; hop <= 5; hop++) {
    const response = await publicFetch(url, signal);
    const location = response.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    return { response, url };
  }
  throw new PdfError("Too many PDF redirects.");
}

async function readPdfResponse(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new PdfError(`PDF download failed (HTTP ${response.status}).`);
  }
  const bytes = await readLimitedBytes(response, limit);
  if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new PdfError("Missing %PDF- header. This file is not a PDF.");
  return bytes;
}

export async function fetchPdfBytes(url: string, limit = MAX_PDF_BYTES, timeoutMs = 30_000, signal?: AbortSignal): Promise<Buffer> {
  try {
    const { response } = await fetchPublicResponse(url, downloadSignal(timeoutMs, signal));
    return await readPdfResponse(response, limit);
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof PdfError) throw err;
    throw new PdfError("Could not download PDF. Check the URL or refresh the attachment.");
  }
}

/** Let Exa handle ordinary pages, including sites that refuse a direct request. */
export async function probePdfBytes(url: string, signal?: AbortSignal): Promise<Buffer | null> {
  try {
    const { response, url: target } = await fetchPublicResponse(url, downloadSignal(8_000, signal));
    if (isPdf(target.pathname, response.headers.get("content-type"))) return await readPdfResponse(response, MAX_PDF_BYTES);
    await response.body?.cancel();
    return null;
  } catch (err) {
    signal?.throwIfAborted();
    if (err instanceof PdfBlockedError) throw err;
    return null;
  }
}
