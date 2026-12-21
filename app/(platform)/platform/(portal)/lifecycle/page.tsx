import { requirePlatformPortal } from "@/features/platform/guard";
import { lifecycleQueue } from "@/features/platform/lifecycle-queries";
import { ApproveBatch, LifecycleControls } from "@/features/platform/lifecycle-panel";
import { formatPlatformDate, formatPlatformDateTime } from "@/features/platform/format";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

/**
 * V2-13c 13C-04 (SUB §9.3 data lifecycle queue; D-5, D-9): upcoming archives (notices, export, backup), archived clinics and their
 * purge eligibility, purge batches (dry-run counts per clinic, approval with typed confirmation), deletion certificates.
 */
const yes = (v: boolean) => (v ? "Yes" : "No");
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export default async function LifecyclePage() {
  await requirePlatformPortal();
  const q = await lifecycleQueue();
  return (
    <div className="space-y-8" data-platform-lifecycle>
      <div className="space-y-2">
        <h1 className="text-title-1 font-semibold">Data lifecycle</h1>
        <p className="text-body-sm text-fg-muted">
          Archives run automatically after an on-demand backup. Purges run only for an approved batch, after its own backup.
        </p>
        <LifecycleControls />
      </div>

      <section className="space-y-2" aria-labelledby="archives">
        <h2 id="archives" className="text-title-3 font-semibold">Upcoming archives</h2>
        {q.archives.length === 0 ? (
          <p className="text-fg-muted">None.</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Clinic</TableHead>
                  <TableHead>Archive on</TableHead>
                  <TableHead>Notices sent</TableHead>
                  <TableHead>Export</TableHead>
                  <TableHead>Backup</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.archives.map((a) => (
                  <TableRow key={a.tenantId} data-archive-row={a.tenantId}>
                    <TableCell>{a.clinicName}</TableCell>
                    <TableCell>{a.archiveAt ? formatPlatformDate(a.archiveAt) : "—"}</TableCell>
                    <TableCell>{a.notices.join(", ") || "—"}</TableCell>
                    <TableCell>{a.exportStatus ?? "None"}</TableCell>
                    <TableCell>{a.backup ?? "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <section className="space-y-2" aria-labelledby="purges">
        <h2 id="purges" className="text-title-3 font-semibold">Archived clinics</h2>
        {q.purges.length === 0 ? (
          <p className="text-fg-muted">None.</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Clinic</TableHead>
                  <TableHead>Purge from</TableHead>
                  <TableHead>Owner asked to delete</TableHead>
                  <TableHead>Due now</TableHead>
                  <TableHead>Notices sent</TableHead>
                  <TableHead>Export offered</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {q.purges.map((p) => (
                  <TableRow key={p.tenantId} data-purge-row={p.tenantId}>
                    <TableCell>{p.clinicName}</TableCell>
                    <TableCell>{p.purgeAfter ?? p.purgeAt ? formatPlatformDate((p.purgeAfter ?? p.purgeAt)!) : "—"}</TableCell>
                    <TableCell>{p.deletionRequestedAt ? formatPlatformDate(p.deletionRequestedAt) : "—"}</TableCell>
                    <TableCell>{yes(p.eligible)}</TableCell>
                    <TableCell>{yes(p.noticesOk)}</TableCell>
                    <TableCell>{yes(p.exportOk)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <section className="space-y-3" aria-labelledby="batches">
        <h2 id="batches" className="text-title-3 font-semibold">Purge batches</h2>
        {q.batches.length === 0 ? <p className="text-fg-muted">None.</p> : null}
        {q.batches.map((b) => (
          <article key={b.id} className="space-y-2 rounded-lg border border-border bg-surface p-4" data-batch={b.id}>
            <p className="text-body-sm">
              <span className="font-semibold" data-batch-status>
                {b.status}
              </span>{" "}
              · dry run {formatPlatformDateTime(b.dryRunAt)} · {b.tenants} clinics · {b.rows} rows · backup {b.backupOk ? "reported" : b.backupStatus === "failed" ? "failed (asked again)" : "pending"}
              {b.dropped > 0 ? ` · ${b.dropped} clinic(s) came back and were left out` : ""}
              {b.override ? " · override recorded" : ""}
            </p>
            <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Clinic</TableHead>
                    <TableHead className="text-right">Rows</TableHead>
                    <TableHead className="text-right">Files</TableHead>
                    <TableHead>Notices</TableHead>
                    <TableHead>Export</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {b.clinics.map((c) => (
                    <TableRow key={c.tenantId}>
                      <TableCell>{c.clinicName}</TableCell>
                      <TableCell className="text-right">{c.rows}</TableCell>
                      <TableCell className="text-right">
                        {c.storageObjects} ({mb(c.storageBytes)})
                      </TableCell>
                      <TableCell>{yes(c.noticesOk)}</TableCell>
                      <TableCell>{yes(c.exportOk)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            {b.status === "dry_run" ? (
              <ApproveBatch batchId={b.id} tenants={b.tenants} needsOverride={b.clinics.some((c) => !c.noticesOk || !c.exportOk)} />
            ) : null}
          </article>
        ))}
      </section>

      <section className="space-y-2" aria-labelledby="certificates">
        <h2 id="certificates" className="text-title-3 font-semibold">Deletion certificates</h2>
        {q.certificates.length === 0 ? (
          <p className="text-fg-muted">None.</p>
        ) : (
          <ul className="space-y-2">
            {q.certificates.map((c) => (
              <li key={c.id} className="rounded-md border border-border p-3 text-body-sm" data-certificate={c.tenantId}>
                <p className="font-semibold">
                  {c.clinicName} · purged {formatPlatformDateTime(c.purgedAt)}
                </p>
                <p>
                  Certificate {c.id} · {Object.values(c.counts).reduce((x, y) => x + y, 0)} rows in {Object.keys(c.counts).length} tables ·{" "}
                  {c.storageObjects} files ({mb(c.storageBytes)})
                </p>
                <p className="text-fg-muted">{c.note}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
