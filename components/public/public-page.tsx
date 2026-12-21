import React from "react";
import { Building2, CircleAlert, CircleCheck, Clock, Phone } from "lucide-react";
import { cn } from "@/lib/utils";
import { BUTTON_BASE, BUTTON_INTERACTIVE, BUTTON_SIZE, BUTTON_VARIANT, FOCUS_RING, TRANSITION } from "@/lib/ui/variants";

/**
 * The public token pages' parts (V2-11 11-05; M4.7): `/r/<token>`, `/reports/view?token=`, `/reschedule/<token>`. Server-safe (no hooks, no
 * client module), V2-06 tokens only, 320 px first: one column of at most 480 px (a report preview may use 896), 16 px gutters, 44 px targets.
 *
 * A page shows the clinic's name, the state in words (never colour alone: each tone has its own icon) and, when the clinic's number is known
 * for that state, a "Call clinic" link (`tel:`). Every state card carries `data-public-state` for the specs. Nothing here reads data: each page
 * passes exactly the fields it showed before 11-05 (11-NOTES lists them per page).
 */

export type PublicTone = "neutral" | "warning" | "danger" | "success";

const TONE_ICON: Record<PublicTone, { icon: React.ComponentType<React.SVGProps<SVGSVGElement>>; className: string }> = {
  neutral: { icon: Building2, className: "bg-surface-muted text-fg-secondary" },
  warning: { icon: Clock, className: "bg-warning-bg text-warning-fg" },
  danger: { icon: CircleAlert, className: "bg-danger-bg text-danger-fg" },
  success: { icon: CircleCheck, className: "bg-success-bg text-success-fg" },
};

/** A link that looks like a button (no link wrapping a button), from the V2-06 button classes. */
export function linkButtonClassName(variant: "primary" | "secondary", className?: string): string {
  return cn(BUTTON_BASE, TRANSITION, FOCUS_RING, BUTTON_SIZE.lg, BUTTON_VARIANT[variant], BUTTON_INTERACTIVE[variant], className);
}

/** The page frame: the canvas, a centred column and the landmark. */
export function PublicPage({ children, wide = false, className }: { children: React.ReactNode; wide?: boolean; className?: string }) {
  return (
    <div className="min-h-app bg-canvas px-4 py-6 sm:py-10">
      <main className={cn("mx-auto flex w-full min-w-0 flex-col gap-4", wide ? "max-w-4xl" : "max-w-[480px]", className)}>{children}</main>
    </div>
  );
}

/** A surface card. */
export function PublicCard({ children, className, ...rest }: React.HTMLAttributes<HTMLElement>) {
  return (
    <section className={cn("min-w-0 rounded-xl border border-border bg-surface p-4 shadow-card sm:p-5", className)} {...rest}>
      {children}
    </section>
  );
}

/** "Call clinic" as a `tel:` link; nothing when the number is unknown. */
export function CallClinicLink({
  phone,
  variant = "primary",
  label = "Call clinic",
  className,
}: {
  phone: string | null | undefined;
  variant?: "primary" | "secondary";
  label?: string;
  className?: string;
}) {
  if (!phone) return null;
  return (
    <a href={`tel:${phone}`} className={linkButtonClassName(variant, className)} data-call-clinic="">
      <Phone aria-hidden="true" className="size-4" />
      <span>{label}</span>
    </a>
  );
}

/** The clinic's header: its name (the page's h1 unless `level` says otherwise), the address when shown, and Call clinic. */
export function ClinicHeader({
  name,
  address,
  phone,
  children,
}: {
  name: string;
  address?: string | null;
  phone?: string | null;
  children?: React.ReactNode;
}) {
  return (
    <PublicCard aria-label="Clinic">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <Building2 aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-accent" />
          <div className="min-w-0">
            <h1 className="text-title-2 break-words text-fg" data-public-clinic="">
              {name}
            </h1>
            {address && <p className="mt-0.5 break-words text-body-sm text-fg-muted">{address}</p>}
            {children}
          </div>
        </div>
        <CallClinicLink phone={phone} variant="secondary" className="shrink-0" />
      </div>
    </PublicCard>
  );
}

/** One state of a public link (invalid, expired, revoked, clinic unavailable, done…): icon, title (h1), text, Call clinic when known. */
export function PublicStateCard({
  state,
  tone,
  title,
  children,
  phone,
  action,
}: {
  state: string;
  tone: PublicTone;
  title: string;
  children?: React.ReactNode;
  phone?: string | null;
  action?: React.ReactNode;
}) {
  const { icon: Icon, className } = TONE_ICON[tone];
  return (
    <PublicCard data-public-state={state} className="flex flex-col items-center gap-3 text-center">
      <span className={cn("flex size-12 items-center justify-center rounded-pill", className)}>
        <Icon aria-hidden="true" className="size-6" />
      </span>
      <h1 className="text-title-2 text-fg">{title}</h1>
      {children && <div className="w-full text-body-sm text-fg-secondary">{children}</div>}
      {(phone || action) && (
        <div className="flex w-full flex-col gap-2">
          {action}
          <CallClinicLink phone={phone} className="w-full" />
        </div>
      )}
    </PublicCard>
  );
}

/** A label/value list (the details of a document or an appointment). */
export function DetailList({ items }: { items: Array<{ label: string; value: React.ReactNode; testId?: string }> }) {
  return (
    <dl className="divide-y divide-border-subtle text-body-sm">
      {items.map((item) => (
        <div key={item.label} className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 py-2" data-detail={item.testId}>
          <dt className="text-fg-muted">{item.label}</dt>
          <dd className="min-w-0 break-words text-right font-medium text-fg">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
