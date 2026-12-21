/**
 * V2-12B 12B-03 (D-5): the e2e lane's loopback Vertex AI stub. The e2e app server's one Vertex adapter points at it (AI_VERTEX_BASE_URL); nothing
 * of any lane reaches Google. It answers `generateContent` like Vertex does, from a tiny deterministic "model" over the doctor's notes block:
 *   - a segment led by `c/o` gives complaints, by `o/e` examination, by `adv` advice: one item per comma-separated part, the part itself as the
 *     verbatim `source_span`, a readable `text` (capitalised; BD/TDS/OD/SOS written out);
 *   - control words in the notes (synthetic test input only): `stub-503` answers 503, `stub-hang` never answers (the gateway aborts at its
 *     timeout), `stub-garbage` answers text that is not JSON, `stub-invent` adds an item whose span is not in the notes (the post-checks drop it).
 * It records each request body; `GET /__requests` returns `{count, bodies}` and `DELETE /__requests` clears them (the drills assert zero calls).
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface VertexStubServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

const EXPAND: Record<string, string> = { bd: "twice daily", tds: "three times daily", od: "once daily", sos: "if needed", stat: "immediately" };

function readable(part: string): string {
  const words = part
    .trim()
    .split(/\s+/)
    .map((w) => EXPAND[w.toLowerCase()] ?? w);
  const text = words.join(" ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The deterministic draft of a notes block (synthetic input only). */
export function stubDraft(notes: string): Record<string, Array<{ text: string; source_span: string }>> {
  const sections: Record<string, Array<{ text: string; source_span: string }>> = { complaints: [], examination: [], advice: [], diagnosis_as_written: [] };
  for (const raw of notes.split(/[;\n]/)) {
    const seg = raw.trim();
    const m = /^(c\/o|o\/e|adv)\s+(.*)$/i.exec(seg);
    if (!m) continue;
    const key = m[1].toLowerCase() === "c/o" ? "complaints" : m[1].toLowerCase() === "o/e" ? "examination" : "advice";
    for (const part of m[2].split(",")) {
      const span = part.trim();
      if (span && !/^stub-/i.test(span)) sections[key].push({ text: readable(span), source_span: span });
    }
  }
  if (/stub-invent/i.test(notes)) sections.complaints.push({ text: "Chest pain for 1 week", source_span: "chest pain 1 wk" });
  return sections;
}

function notesOf(body: unknown): string {
  const contents = (body as { contents?: Array<{ parts?: Array<{ text?: string }> }> })?.contents ?? [];
  const text = contents.flatMap((c) => c.parts ?? []).map((p) => p.text ?? "").join("\n");
  const m = /<doctor_notes>\n?([\s\S]*?)\n?<\/doctor_notes>/.exec(text);
  return m ? m[1] : "";
}

export async function startVertexStubServer(options: { port?: number } = {}): Promise<VertexStubServer> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/__requests") {
      if (req.method === "DELETE") bodies.length = 0;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ count: bodies.length, bodies }));
      return;
    }
    if (req.method !== "POST" || !/\/locations\/asia-south1\/publishers\/google\/models\/[^/]+:generateContent$/.test(req.url ?? "")) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
      return;
    }
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      bodies.push(raw);
      let notes = "";
      try {
        notes = notesOf(JSON.parse(raw));
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (/stub-hang/i.test(notes)) return; // never answers: the gateway aborts at its timeout
      if (/stub-503/i.test(notes)) {
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: 503, message: "unavailable", status: "UNAVAILABLE" } }));
        return;
      }
      const text = /stub-garbage/i.test(notes) ? "this is not json {" : JSON.stringify(stubDraft(notes));
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 80, totalTokenCount: 480 },
        }),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
