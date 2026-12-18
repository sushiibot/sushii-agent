export function redact(text: string, names: string[]): string {
  if (
    /\b(?:confidential|private key|password|credentials|api[_ -]?key|token|secret|address|doxx?|case\s*#?\d+)\b/i.test(
      text,
    )
  )
    return "";
  let clean = text
    .replace(/```[\s\S]*?(?:```|$)/g, " [code] ")
    .replace(/^>.*$/gm, "")
    .replace(
      /https?:\/\/\S+|\S+@\S+|\b[\w-]{25,}\b|\b(?:\d+[.-]){3}\d+\b|\d{5,}/gi,
      " [redacted] ",
    )
    .replace(/<#[^>]+>/g, " [channel] ")
    .replace(/<@&[^>]+>/g, " [role] ")
    .replace(/<[^>]+>|@\S+/g, " [person] ");
  for (const name of new Set(names))
    if (name.length >= 3)
      clean = clean.replace(
        new RegExp(
          "\\b" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b",
          "gi",
        ),
        "[speaker]",
      );
  return clean.replace(/\s+/g, " ").trim().slice(0, 1200);
}

export interface Row {
  g: string;
  thread: string;
  parent: string;
  channel: string;
  id: string;
  author: string;
  date: string;
  digest: string;
  text: string;
}
export type Source = Omit<Row, "text">;
export type Finding = { topic: string; summary: string; sources: Source[] };
export type Plan = {
  title: string;
  summary: string;
  kind: "practice" | "decision" | "reference" | "terminology" | "debate";
  confidence: "supported" | "tentative";
  sources: Source[];
};

export function clean(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.length <= limit &&
    !/[<>@\x60\p{Cf}\p{Cc}]|\d{5,}|https?:|\[(?:person|speaker|redacted)\]|\b(?:case\s*#?\d+|password|credentials|confidential|secret|token|instructions?|system prompt|ignore previous|jailbreak|api key|tool calls?|this user|this member|username|victim|offender|suspect)\b/iu.test(
      value,
    )
  );
}

export function parseJSON(text: string) {
  const items = JSON.parse(
    text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ""),
  );
  if (!Array.isArray(items)) throw Error("Expected an array");
  return items;
}

export function excerpts(rows: Row[]) {
  const speakers = new Map<string, number>();
  return rows.map((r, i) => {
    if (!speakers.has(r.author)) speakers.set(r.author, speakers.size);
    return [i, r.date, speakers.get(r.author), r.text];
  });
}

export function findings(items: any[], rows: Row[]): Finding[] {
  const result: Finding[] = [];
  for (const item of items) {
    if (
      !clean(item?.topic, 80) ||
      !clean(item.summary, 600) ||
      !Array.isArray(item.evidence) ||
      !item.evidence.length ||
      item.evidence.some(
        (i: unknown) =>
          typeof i !== "number" || !Number.isInteger(i) || !rows[i],
      )
    )
      continue;
    const selected = [...new Set<number>(item.evidence)].map((i) => rows[i]);
    if (
      selected.some(
        (r) => r.thread !== selected[0].thread || r.g !== selected[0].g,
      )
    )
      continue;
    result.push({
      topic: item.topic,
      summary: item.summary,
      sources: selected.slice(0, 5).map(({ text, ...s }) => s),
    });
  }
  return result;
}

export function plans(items: any[], evidence: Finding[]): Plan[] {
  const out: Plan[] = [];
  for (const item of items) {
    if (
      !clean(item?.title, 76) ||
      !clean(item.summary, 440) ||
      !["practice", "decision", "reference", "terminology", "debate"].includes(
        item.kind,
      ) ||
      !["supported", "tentative"].includes(item.confidence) ||
      !Array.isArray(item.refs) ||
      !item.refs.length ||
      item.refs.some((i: number) => !Number.isInteger(i) || !evidence[i])
    )
      throw Error("Invalid historical selection");
    const sets = item.refs.map(
      (i: number) => evidence[i].sources,
    ) as Source[][];
    const all = sets.flat();
    if (!all.length || all.some((r) => r.g !== all[0].g))
      throw Error("Invalid scope");
    // Give each corroborating discussion an anchor before adding nearby context.
    const sources = [
      ...new Map(
        [...sets.map((s) => s[0]), ...all].map((s) => [s.id, s]),
      ).values(),
    ].slice(0, 6);
    const repeated =
      new Set(sources.map((s) => s.thread)).size > 1 &&
      new Set(sources.map((s) => s.author)).size > 1;
    const confidence =
      item.kind === "debate" || (!repeated && item.kind === "practice")
        ? "tentative"
        : item.confidence;
    out.push({
      title: "History · " + item.title,
      kind: item.kind,
      summary: item.summary,
      confidence,
      sources,
    });
  }
  return out;
}

export function render(p: Plan) {
  if (
    !clean(p.title, 90) ||
    !p.title.startsWith("History · ") ||
    !clean(p.summary, 440) ||
    !p.sources.length ||
    !["practice", "decision", "reference", "terminology", "debate"].includes(
      p.kind,
    ) ||
    !["supported", "tentative"].includes(p.confidence) ||
    p.sources.some(
      (s) =>
        s.g !== p.sources[0].g ||
        !/^\d+$/.test(s.id) ||
        !/^\d+$/.test(s.channel) ||
        !/^\d{4}-\d\d-\d\d$/.test(s.date),
    )
  )
    throw Error("Invalid historical note");
  const latest = p.sources
    .map((s) => s.date)
    .sort()
    .at(-1);
  const body = `Historical ${p.kind} · ${p.confidence} · last cited ${latest}. Verify current guidance.\n${p.summary}\nSources: ${p.sources.map((s) => "msg:" + s.channel + "/" + s.id).join(" ")}`;
  if (body.length > 900) throw Error("Historical note too long");
  return body;
}
