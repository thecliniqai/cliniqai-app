import { requirePlatformPortal } from "@/features/platform/guard";
import { deadLetters, openAlerts, rumReport } from "@/features/platform/queries";
import { formatPlatformDateTime } from "@/features/platform/format";
import { ReplayDialog } from "@/features/platform/ops-actions";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { en } from "@/messages/en";

export const dynamic = "force-dynamic";

const RUM_DAYS = 7;

/**
 * V2-13c 13C-02 (D-13): read-only ops panels through aal2-guarded `platform.*` wrappers: the dead jobs (kind, attempts, the
 * error's code word, dates; never a payload) with one Replay per job (reason, audited), the RUM p50/p75/p95 table over the last
 * 7 days (`ops.rum_report`), and the open alerts (rule, severity, count, dates).
 */
export default async function PlatformOpsPage() {
  await requirePlatformPortal();
  const t = en.platform.ops;
  const [dead, rum, alerts] = await Promise.all([deadLetters(), rumReport(RUM_DAYS), openAlerts()]);
  const ms = (v: number | null) => (v === null ? "—" : String(Math.round(v)));

  return (
    <div className="space-y-6" data-platform-ops>
      <h1 className="text-title-1 font-semibold">{t.title}</h1>

      <section aria-labelledby="ops-dead" className="space-y-2" data-ops-dead-letters>
        <h2 id="ops-dead" className="text-title-3 font-semibold">
          {t.dead_letters}
        </h2>
        {dead.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.no_dead_letters}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_kind}</TableHead>
                  <TableHead className="text-right">{t.col_attempts}</TableHead>
                  <TableHead>{t.col_error}</TableHead>
                  <TableHead>{t.col_created}</TableHead>
                  <TableHead>{t.col_finished}</TableHead>
                  <TableHead>{en.platform.tenant.col_actions}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {dead.map((j) => (
                  <TableRow key={j.jobId} data-dead-job={j.jobId}>
                    <TableCell className="font-medium">{j.kind}</TableCell>
                    <TableCell className="text-right tabular-nums">{j.attempts}</TableCell>
                    <TableCell className="break-words">{j.lastErrorCode ?? "—"}</TableCell>
                    <TableCell className="whitespace-nowrap">{formatPlatformDateTime(j.createdAt)}</TableCell>
                    <TableCell className="whitespace-nowrap">{j.finishedAt ? formatPlatformDateTime(j.finishedAt) : "—"}</TableCell>
                    <TableCell>
                      <ReplayDialog jobId={j.jobId} kind={j.kind} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <section aria-labelledby="ops-rum" className="space-y-2" data-ops-rum>
        <h2 id="ops-rum" className="text-title-3 font-semibold">
          {t.rum}
        </h2>
        {rum.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.no_rum}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_env}</TableHead>
                  <TableHead>{t.col_screen}</TableHead>
                  <TableHead>{t.col_metric}</TableHead>
                  <TableHead>{t.col_device}</TableHead>
                  <TableHead className="text-right">{t.col_samples}</TableHead>
                  <TableHead className="text-right">p50</TableHead>
                  <TableHead className="text-right">p75</TableHead>
                  <TableHead className="text-right">p95</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rum.map((r) => (
                  <TableRow key={`${r.environment}|${r.screen}|${r.metric}|${r.device}`}>
                    <TableCell>{r.environment}</TableCell>
                    <TableCell className="break-words">{r.screen}</TableCell>
                    <TableCell>{r.metric}</TableCell>
                    <TableCell>{r.device}</TableCell>
                    <TableCell className="text-right tabular-nums">{r.samples}</TableCell>
                    <TableCell className="text-right tabular-nums">{ms(r.p50)}</TableCell>
                    <TableCell className="text-right tabular-nums">{ms(r.p75)}</TableCell>
                    <TableCell className="text-right tabular-nums">{ms(r.p95)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>

      <section aria-labelledby="ops-alerts" className="space-y-2" data-ops-alerts>
        <h2 id="ops-alerts" className="text-title-3 font-semibold">
          {t.alerts}
        </h2>
        {alerts.length === 0 ? (
          <p className="text-body-sm text-fg-muted">{t.no_alerts}</p>
        ) : (
          <TableContainer tabIndex={0} role="region" aria-label="Table (scrolls sideways on small screens)">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t.col_rule}</TableHead>
                  <TableHead>{t.col_severity}</TableHead>
                  <TableHead className="text-right">{t.col_count}</TableHead>
                  <TableHead>{t.col_first}</TableHead>
                  <TableHead>{t.col_last}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {alerts.map((a) => (
                  <TableRow key={a.alertId}>
                    <TableCell className="font-medium break-words">{a.rule}</TableCell>
                    <TableCell>
                      <Badge color={a.severity === "critical" || a.severity === "high" ? "error" : "warning"}>{a.severity}</Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{a.count}</TableCell>
                    <TableCell className="whitespace-nowrap">{formatPlatformDateTime(a.firstSeen)}</TableCell>
                    <TableCell className="whitespace-nowrap">{formatPlatformDateTime(a.lastSeen)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </section>
    </div>
  );
}
