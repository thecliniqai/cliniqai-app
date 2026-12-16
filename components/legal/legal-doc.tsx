import type { ReactNode } from "react";
import { formatLegalDate, LEGAL_LAST_UPDATED, PHONE_PLACEHOLDER, SUPPORT_PHONE } from "@/lib/legal/business";

/**
 * CLQ-24: the building blocks of a public legal page (`app/legal/**`). One `h1` per page, then numbered `h2` sections; body text at
 * the 16/24 body size on a readable measure (the layout caps the width). Every page shows the single `LEGAL_LAST_UPDATED` date.
 * Server Components only (no state).
 */
export function LegalDoc({ title, summary, children }: { title: string; summary?: ReactNode; children: ReactNode }) {
  return (
    <article className="flex flex-col gap-8" data-legal-page="">
      <header className="flex flex-col gap-2 border-b border-border pb-6">
        <h1 className="font-display text-title-1 tracking-title text-fg">{title}</h1>
        <p className="text-body-sm text-fg-muted" data-testid="legal-last-updated">
          Last updated: <time dateTime={LEGAL_LAST_UPDATED}>{formatLegalDate(LEGAL_LAST_UPDATED)}</time>
        </p>
        {summary ? <div className="text-body text-fg-secondary">{summary}</div> : null}
      </header>
      {children}
    </article>
  );
}

export function LegalSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <h2 id={`${id}-title`} className="text-title-3 font-semibold text-fg scroll-mt-4">
        {title}
      </h2>
      {children}
    </section>
  );
}

export function P({ children }: { children: ReactNode }) {
  return <p className="text-body text-fg">{children}</p>;
}

export function List({ children }: { children: ReactNode }) {
  return <ul className="ml-5 flex list-disc flex-col gap-1.5 text-body text-fg marker:text-fg-muted">{children}</ul>;
}

/** An email address as a `mailto:` link (wraps on narrow screens). */
export function Email({ address }: { address: string }) {
  return (
    <a
      href={`mailto:${address}`}
      className="break-all font-semibold text-accent underline-offset-2 hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
    >
      {address}
    </a>
  );
}

/** The support phone number, or the marked placeholder while the PO has not supplied one. */
export function Phone() {
  if (SUPPORT_PHONE) {
    return (
      <a
        href={`tel:${SUPPORT_PHONE.replace(/\s+/g, "")}`}
        className="font-semibold text-accent underline-offset-2 hover:underline rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {SUPPORT_PHONE}
      </a>
    );
  }
  return <span data-placeholder="phone">{PHONE_PLACEHOLDER}</span>;
}
