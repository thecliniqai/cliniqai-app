"use client";

import React, { useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";

/**
 * CLQ-43: the shared PDF's page 1 as an image (`/api/r/<token>?preview=page1`, drawn on the server). An `<iframe>` of the PDF stayed an empty grey box on phones
 * (Android Chrome, iOS WebKit) and in headless Chromium, which is where patients open these WhatsApp links. When the image cannot be drawn (an encrypted
 * or unreadable PDF; the route answers 404) a short notice points to the "Download Official PDF" button below, which always opens the document itself.
 */
export function PdfPagePreview({ src, alt }: { src: string; alt: string }) {
  const ref = useRef<HTMLImageElement | null>(null);
  const [failed, setFailed] = useState(false);

  // An image that failed before React attached `onError` (it loads while the page hydrates) is caught here.
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) setFailed(true);
  }, []);

  if (failed) {
    return (
      <div role="status" className="space-y-2 p-6 text-center" data-testid="share-document-preview-unavailable">
        <FileText aria-hidden="true" className="mx-auto size-10 text-fg-icon" />
        <p className="text-body-sm text-fg-secondary">The preview is not available. Open the PDF with the button below.</p>
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a same-origin, no-store image of a private document: never through the image optimiser
    <img
      ref={ref}
      src={src}
      alt={alt}
      decoding="async"
      // A4 at the server's 1000 px width: the box keeps its size while the image loads (no layout jump).
      width={1000}
      height={1414}
      onError={() => setFailed(true)}
      data-testid="share-document-preview"
      className="h-auto max-h-[70vh] w-auto max-w-full object-contain shadow-sm"
    />
  );
}
