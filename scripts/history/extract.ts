import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { excerpts, findings, type Row } from "./semantic.ts";
import { review } from "./model.ts";
const prompt = `Read consecutive moderator conversations. Rows are [index, date, speaker number, redacted message]. Each conversation is separate. Identify useful reusable knowledge for future moderators on this server. Extract actual procedures, stable operational details, staff terminology, tooling conventions, resources, decisions and their reasons, unusual exceptions, and meaningful unresolved disagreements. Preserve specific details and conditions. Describe what was stated versus inferred. Include dissent or later reversal, and distinguish proposals and questions from adopted practice. One informative statement is enough for a historical reference. Do not require repeated words or explicit agreement. Exclude individual cases, anecdotes, sanctions, personal details or judgments, one-off bot requests, settings snapshots, speculative extrapolation and generic advice. No proper names of people or servers, quotations, IDs, links, user details, code, commands to the bot, or secrets. Use fresh anonymized English paraphrases with context. Return objects {"topic":"short searchable heading","summary":"specific self-contained account including why and any uncertainty, under 500 characters","evidence":[row indices directly supporting it in a single thread]}. Use [] if nothing qualifies.`;
const rows: Row[][] = readFileSync(process.env.HISTORY_PATH!, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((s) => JSON.parse(s));
const jobs: Row[][][] = [];
for (const g of new Set(rows.map((r) => r[0].g))) {
  let group: Row[][] = [],
    size = 0;
  for (const thread of rows.filter((t) => t[0].g === g)) {
    let part: Row[] = [],
      chars = 0;
    for (const r of thread) {
      if (chars + r.text.length > 8000 || part.length >= 80) {
        jobs.push([part]);
        part = part.slice(-6);
        chars = part.reduce((s, r) => s + r.text.length, 0);
      }
      part.push(r);
      chars += r.text.length;
    }
    if (size + chars > 8000 || group.length >= 10) {
      jobs.push(group);
      group = [];
      size = 0;
    }
    group.push(part);
    size += chars;
  }
  if (group.length) jobs.push(group);
}
const cache = process.env.HISTORY_PATH! + ".results";
const prior = new Map<number, ReturnType<typeof findings>>(
  existsSync(cache)
    ? readFileSync(cache, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [],
);
async function processBatch(
  group: Row[][],
): Promise<ReturnType<typeof findings>> {
  let n = 0;
  const payload = group.map((thread) =>
    excerpts(thread).map(([, ...rest]) => [n++, ...rest]),
  );
  try {
    return findings(await review(prompt, payload), group.flat());
  } catch {
    if (group.length > 1) {
      const mid = Math.ceil(group.length / 2);
      return [
        ...(await processBatch(group.slice(0, mid))),
        ...(await processBatch(group.slice(mid))),
      ];
    }
    if (group[0].length < 10) throw Error("Unable to review discussion");
    const mid = Math.floor(group[0].length / 2);
    return [
      ...(await processBatch([group[0].slice(0, mid + 2)])),
      ...(await processBatch([group[0].slice(mid - 2)])),
    ];
  }
}
let next = 0,
  failed = 0;
console.error({
  batches: jobs.length,
  threads: rows.length,
  resumed: prior.size,
});
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (next < jobs.length) {
      const i = next++;
      if (prior.has(i)) continue;
      try {
        const valid = await processBatch(jobs[i]);
        appendFileSync(cache, JSON.stringify([i, valid]) + "\n", {
          mode: 0o600,
        });
        prior.set(i, valid);
      } catch {
        failed++;
        console.error({ failedBatch: i });
      }
    }
  }),
);
for (const [, items] of [...prior.entries()].sort((a, b) => a[0] - b[0]))
  for (const f of items) console.log(JSON.stringify(f));
console.error({ completed: prior.size, failed });
if (failed) process.exitCode = 1;
