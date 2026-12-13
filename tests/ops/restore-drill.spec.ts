/**
 * V2-15 15-04 (FT-02, P0-16b; roadmap §17.1 G6): `node scripts/ops/restore-drill.mjs --local` against real local
 * stacks. Synthetic data only, loopback only.
 *
 * - Always (DB lane, primary stack running): a target stack that is not running is refused (exit 2) before any dump.
 * - Nightly lane only (`restore-drill` job; also lane runs given a second stack slot): with RESTORE_DRILL_TARGET_OFFSET
 *   set, the full drill: dump the primary stack, create and start a second stack (generated workdir outside the
 *   repository, project `clinicos-restore`, ports 543xx + offset), restore, row counts, the pgTAP suite
 *   (supabase/tests/database) on the restored database, RPO/RTO from the tool's timestamps, target stopped with
 *   --no-backup. The test is registered only when that variable is set, because the default DB lane has one stack slot
 *   (a registered-but-skipped test would break the "0 skipped" report gate).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FLOOR as PGTAP_FLOOR } from "../../scripts/ci/assert-pgtap-report.mjs";
import { psql } from "../helpers/sql";
import { spawnAsync } from "../helpers/spawn-async";

const ROOT = path.resolve(__dirname, "../..");
const SCRIPT = path.join(ROOT, "scripts/ops/restore-drill.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "restore-drill-spec-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const TARGET_OFFSET = process.env.RESTORE_DRILL_TARGET_OFFSET;
const EVIDENCE_OUT = process.env.RESTORE_DRILL_EVIDENCE;

describe("restore drill (local, two stacks)", () => {
  it("refuses a target stack that is not running, before any dump", async () => {
    const target = path.join(tmp, "not-running");
    fs.mkdirSync(path.join(target, "supabase"), { recursive: true });
    fs.writeFileSync(path.join(target, "supabase/config.toml"), 'project_id = "clinicos-restore-never-started"\n[db]\nport = 59922\n');
    const r = await spawnAsync(process.execPath, [SCRIPT, "--local", "--target-workdir", target], { cwd: ROOT, env: process.env });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("refused: the target stack is not running");
    expect(r.stdout).not.toContain("restore-drill.dump");
  }, 180_000);

  if (TARGET_OFFSET) {
    it(
      "dumps the primary stack, restores into a second stack, the pgTAP suite is green there and RPO/RTO are recorded",
      async () => {
        const target = path.join(tmp, "target");
        const evidence = path.join(tmp, "restore-drill-local.json");
        const r = await spawnAsync(
          process.execPath,
          [SCRIPT, "--local", "--target-workdir", target, "--init-target", "--target-offset", TARGET_OFFSET, "--start-target", "--evidence", evidence],
          { cwd: ROOT, env: process.env, maxBuffer: 256 * 1024 * 1024 },
        );
        if (EVIDENCE_OUT && fs.existsSync(evidence)) fs.copyFileSync(evidence, EVIDENCE_OUT);
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        const e = JSON.parse(fs.readFileSync(evidence, "utf8"));
        expect(e).toMatchObject({ format_version: 1, kind: "restore-drill-local", result: "pass", target_project: "clinicos-restore" });
        expect(Object.values(e.checks).every((v) => v === true)).toBe(true);
        expect(e.counts.tables).toBeGreaterThan(50);
        expect(e.counts.rows).toBeGreaterThan(0);
        expect(e.counts.mismatched_tables).toBe(0);
        expect(e.counts.pgtap_not_ok).toBe(0);
        // The whole suite ran on the restored database, not a subset: at least the CI pgTAP gate's floor.
        expect(e.counts.pgtap_ok).toBeGreaterThanOrEqual(PGTAP_FLOOR);
        // Independent of the tool: the restored migration history has every migration the source stack applied.
        expect(e.counts.migrations).toBe(Number(psql("select count(*) from supabase_migrations.schema_migrations")[0]));
        // RPO/RTO from the tool's own timestamps, inside the R-4 targets.
        expect(e.rpo_seconds).toBe(Math.round((Date.parse(e.restore_started_at) - Date.parse(e.dump_started_at)) / 1000));
        expect(e.rto_seconds).toBe(Math.round((Date.parse(e.checks_green_at) - Date.parse(e.restore_started_at)) / 1000));
        expect(e.rpo_seconds).toBeLessThanOrEqual(43200);
        expect(e.rto_seconds).toBeLessThanOrEqual(14400);
        // Counts only: no URL, host or credential in the evidence.
        expect(JSON.stringify(e)).not.toMatch(/postgres(ql)?:\/\/|127\.0\.0\.1|localhost|password/i);
        // The target stack was stopped with its data volumes removed.
        const running = execFileSync("docker", ["ps", "--filter", "name=supabase_db_clinicos-restore", "--format", "{{.Names}}"], { encoding: "utf8" });
        expect(running.trim()).toBe("");
      },
      60 * 60 * 1000,
    );
  }
});
