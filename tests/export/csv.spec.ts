/**
 * V2-13c 13C-03 (SUB-06, D-6): RFC 4180 CSV for the clinic export (lib/export/csv.ts): escaping, value formatting, the
 * OWASP formula-injection guard, the header record and CRLF record endings. Synthetic values only.
 */
import { describe, expect, it } from "vitest";
import { csvField, csvRow, csvStream } from "@/lib/export/csv";

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const part of stream) out += part;
  return out;
}

describe("csvField", () => {
  it.each<[string, unknown, string]>([
    ["plain text", "Asha Test", "Asha Test"],
    ["comma", "a,b", '"a,b"'],
    ["quote doubled", 'say "hi"', '"say ""hi"""'],
    ["CR", "a\rb", '"a\rb"'],
    ["LF", "a\nb", '"a\nb"'],
    ["CRLF inside a field", "line 1\r\nline 2", '"line 1\r\nline 2"'],
    ["unicode kept as is", "रिपोर्ट – café ✓", "रिपोर्ट – café ✓"],
    ["empty string", "", ""],
    ["null", null, ""],
    ["undefined", undefined, ""],
    ["Date", new Date("2026-11-30T10:21:34.5Z"), "2026-11-30T10:21:34.500Z"],
    ["invalid Date", new Date("nope"), ""],
    ["true", true, "true"],
    ["false", false, "false"],
    ["integer", 149900, "149900"],
    ["negative number is not guarded", -5, "-5"],
    ["bigint", 12345678901234567890n, "12345678901234567890"],
    ["object as JSON, quoted", { a: 1, b: "x" }, '"{""a"":1,""b"":""x""}"'],
    ["array as JSON, quoted", [1, 2], '"[1,2]"'],
    ["single-element array without separators", ["x"], '"[""x""]"'],
  ])("%s", (_label, value, expected) => {
    expect(csvField(value)).toBe(expected);
  });

  it.each([
    ["=", "=SUM(A1:A9)", "'=SUM(A1:A9)"],
    ["+", "+91 98xxx", "'+91 98xxx"],
    ["-", "-2+3", "'-2+3"],
    ["@", "@cmd", "'@cmd"],
    ["TAB", "\t=1", "'\t=1"],
  ])("guards a string starting with %s", (_char, value, expected) => {
    expect(csvField(value)).toBe(expected);
  });

  it("guards a string starting with CR and then quotes it", () => {
    expect(csvField("\r=1")).toBe("\"'\r=1\"");
  });

  it("guards and quotes a formula that also contains a comma and quotes", () => {
    expect(csvField('=HYPERLINK("http://x","y")')).toBe('"\'=HYPERLINK(""http://x"",""y"")"');
  });

  it("does not guard the characters when they are not first", () => {
    expect(csvField("a=b+c-d@e")).toBe("a=b+c-d@e");
  });
});

describe("csvRow", () => {
  it("joins fields with commas and ends with CRLF", () => {
    expect(csvRow(["a", 1, null, true, "x,y"])).toBe('a,1,,true,"x,y"\r\n');
  });

  it("an empty row is just CRLF", () => {
    expect(csvRow([])).toBe("\r\n");
  });
});

describe("csvStream", () => {
  it("writes the header then rows in header order with CRLF endings and no BOM", async () => {
    const rows = [
      { id: "p-1", name: "Test, Patient", visits: 3, extra: "dropped" },
      { name: "Line\nbreak", id: "p-2" },
    ];
    const out = await collect(csvStream(["id", "name", "visits"], rows));
    expect(out).toBe('id,name,visits\r\np-1,"Test, Patient",3\r\np-2,"Line\nbreak",\r\n');
    expect(out.charCodeAt(0)).not.toBe(0xfeff);
  });

  it("accepts an async iterable of rows", async () => {
    async function* rows(): AsyncGenerator<Record<string, unknown>> {
      yield { a: "=1" };
      await Promise.resolve();
      yield { a: new Date("2026-01-02T03:04:05Z") };
    }
    expect(await collect(csvStream(["a"], rows()))).toBe("a\r\n'=1\r\n2026-01-02T03:04:05.000Z\r\n");
  });

  it("does not read inherited properties for a header key", async () => {
    expect(await collect(csvStream(["constructor", "toString"], [{}]))).toBe("constructor,toString\r\n,\r\n");
  });

  it("header-only output for no rows", async () => {
    expect(await collect(csvStream(["a", "b"], []))).toBe("a,b\r\n");
  });
});
