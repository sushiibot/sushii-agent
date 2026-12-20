import Exa from "exa-js";
import { secrets } from "../secrets.ts";
import { formatPdfResult, inspectPdfBuffer, PdfError } from "../utils/pdf.ts";
import { probePdfBytes, validatePublicUrl } from "../utils/pdfDownload.ts";

let client: Exa | null | undefined;

function getClient(): Exa | null {
  if (client === undefined) {
    client = secrets.EXA_API_KEY ? new Exa(secrets.EXA_API_KEY) : null;
  }
  return client;
}

const ALLOWED_SEARCH_TYPES = ["auto", "instant", "fast"] as const;
type SearchType = (typeof ALLOWED_SEARCH_TYPES)[number];

interface WebSearchArgs {
  query: string;
  num_results?: number;
  search_type?: SearchType;
}

export interface WebSearchResultItem {
  title: string | null;
  url: string;
  publishedDate: string | null;
  highlights: string[];
}

export async function webSearch(args: WebSearchArgs): Promise<WebSearchResultItem[] | { error: string }> {
  const exa = getClient();
  if (!exa) return { error: "Web search is not configured (missing EXA_API_KEY)" };

  const numResults = Math.min(Math.max(args.num_results ?? 5, 1), 10);
  const type = ALLOWED_SEARCH_TYPES.includes(args.search_type as SearchType) ? args.search_type! : "auto";

  try {
    const res = await exa.search(args.query, {
      type,
      numResults,
      contents: { highlights: true },
    });

    return res.results.map((r) => ({
      title: r.title ?? null,
      url: r.url,
      publishedDate: r.publishedDate ?? null,
      highlights: r.highlights ?? [],
    }));
  } catch (err) {
    return { error: `Web search failed: ${err}` };
  }
}

interface FetchUrlContentArgs {
  url: string;
  outputBudget?: number;
  allowDirectPdf?: boolean;
  signal?: AbortSignal;
}

export interface UrlContentResult {
  title: string | null;
  url: string;
  publishedDate: string | null;
  text: string;
  truncated: boolean;
  pdf?: boolean;
}

const MAX_CONTENT_CHARS = 8000;

function isFetchableUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function fetchUrlContent(args: FetchUrlContentArgs): Promise<UrlContentResult | { error: string }> {
  if (!isFetchableUrl(args.url)) return { error: `Invalid URL: ${args.url} — must be an http or https URL` };

  try {
    args.signal?.throwIfAborted();
    if (args.allowDirectPdf === false) {
      // Auto-mod can reject unsafe literals without resolving or connecting to the supplied host.
      validatePublicUrl(new URL(args.url));
    } else {
      const bytes = await probePdfBytes(args.url, args.signal);
      if (bytes) {
        const pdf = await inspectPdfBuffer(bytes, { outputBudget: args.outputBudget, signal: args.signal });
        return { title: null, url: args.url, publishedDate: null, text: formatPdfResult(pdf), truncated: pdf.nextPage !== null, pdf: true };
      }
    }
  } catch (err) {
    return { error: err instanceof PdfError ? err.message : "Unable to inspect this PDF." };
  }

  const exa = getClient();
  if (!exa) return { error: "Web search is not configured (missing EXA_API_KEY)" };
  try {
    const res = await exa.getContents([args.url], { text: { maxCharacters: MAX_CONTENT_CHARS } });
    const r = res.results[0];
    if (!r) return { error: `No content found for ${args.url}` };

    const text = r.text ?? "";
    return {
      title: r.title ?? null,
      url: r.url,
      publishedDate: r.publishedDate ?? null,
      text,
      truncated: text.length >= MAX_CONTENT_CHARS,
    };
  } catch (err) {
    return { error: `Fetching URL content failed: ${err}` };
  }
}
