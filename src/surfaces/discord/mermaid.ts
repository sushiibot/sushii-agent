import { join } from "node:path";

export type Diagram = { kind: "diagram"; name: string; attachment: Buffer; description: string };

async function renderDiagram(source: string): Promise<Buffer | undefined> {
  if (source.length > 3000 || source.split("\n").length > 60 ||
      !/^(?:(?:graph|flowchart)\s+(?:TD|TB|LR|RL|BT)|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram)\b/i.test(source)) {
    return;
  }
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "mermaidRender.ts")], {
      stdin: new Blob([source]), stdout: "pipe", stderr: "ignore", timeout: 5000,
    });
    const [status, data] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer()]);
    const png = Buffer.from(data);
    if (status === 0 && png.toString("ascii", 1, 4) === "PNG") return png;
  } catch {
    // If the renderer is unavailable, deliver the original fenced source.
  }
}

// Track other fences too so examples nested in a longer Markdown fence stay literal.
export async function splitDiagrams(text: string): Promise<(string | Diagram)[]> {
  const parts: (string | Diagram)[] = [];
  let open: { length: number; start: number; body: number; mermaid: boolean } | undefined;
  let offset = 0;
  let attempts = 0;
  for (const line of text.matchAll(/^ {0,3}(`{3,})([^`\r\n]*)\r?$/gm)) {
    const end = line.index + line[0].length;
    if (!open) {
      open = { length: line[1].length, start: line.index, body: end, mermaid: line[2].trim().toLowerCase() === "mermaid" };
      continue;
    }
    if (line[1].length < open.length || line[2].trim()) continue;
    if (open.mermaid) {
      const source = text.slice(open.body, line.index).trim();
      const attachment = await renderDiagram(source);
      attempts++;
      if (attachment) {
        parts.push(text.slice(offset, open.start), {
          kind: "diagram", name: `diagram-${attempts}.png`, attachment, description: source.slice(0, 1024),
        });
        offset = end;
      }
      if (attempts === 3) break;
    }
    open = undefined;
  }
  parts.push(text.slice(offset));
  return parts;
}
