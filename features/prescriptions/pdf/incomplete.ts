/**
 * A prescription whose content could not be read completely (a failed read of its lines, its diagnoses, the patient, …) is never drawn: a sheet that lacks a
 * medicine looks like a whole one. Readers get this answer instead and try again; a verified archive is served all the same (it holds what was signed).
 */
export class PrescriptionIncompleteError extends Error {
  readonly code = "RX_SOURCE_INCOMPLETE";
  constructor() {
    super("The prescription could not be read completely.");
    this.name = "PrescriptionIncompleteError";
  }
}

export const RX_UNAVAILABLE_TEXT = "The prescription could not be read completely, so it was not opened. The saved record is not affected. Please try again.";

/** The page a person sees in the tab they opened for the PDF. No visit, patient or clinic detail; "Try again" loads the same address. */
const RX_UNAVAILABLE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Prescription not opened</title>
<style>
body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;
font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1f2937}
main{max-width:480px;width:100%;box-sizing:border-box;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px;text-align:center}
h1{font-size:1.125rem;margin:0 0 8px}p{font-size:.875rem;line-height:1.5;margin:0 0 16px;color:#4b5563}
a{display:inline-block;min-height:44px;line-height:44px;padding:0 20px;border-radius:8px;background:#1f2937;color:#fff;font-size:.875rem;font-weight:600;text-decoration:none}
@media print{body{display:none}}
</style>
</head>
<body>
<main data-rx-unavailable="">
<h1>Prescription not opened</h1>
<p>${RX_UNAVAILABLE_TEXT}</p>
<a href="">Try again</a>
</main>
</body>
</html>
`;

/** 503: a page for a tab, the sentence for a script (the Share button then says "PDF unavailable. Try again"). */
export function rxUnavailableResponse(request: Request): Response {
  const page = (request.headers.get("accept") ?? "").includes("text/html");
  return new Response(page ? RX_UNAVAILABLE_HTML : RX_UNAVAILABLE_TEXT, {
    status: 503,
    headers: { "Content-Type": page ? "text/html; charset=utf-8" : "text/plain; charset=utf-8", "Cache-Control": "private, no-store", "Retry-After": "5" },
  });
}
