/**
 * V2-11 11-04 (D-8; plan step 4): moves a user's Auth sessions back in time ON THE LOCAL STACK ONLY, so the session policy
 * (14-day time-box, 7-day inactivity) can be proven without waiting. Writes `auth.sessions.created_at` / `refreshed_at`
 * through `psql` inside the local database container (tests/helpers/sql.ts talks to the loopback Docker container only;
 * there is no network path to a hosted project). Never import from app code.
 */
import { psql } from "./sql";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function timeTravelSessions(userId: string, shift: { createdDaysAgo: number; refreshedDaysAgo?: number | null }): number {
  if (!UUID.test(userId)) throw new Error("session-time-travel: not a user id");
  const created = Number(shift.createdDaysAgo);
  const refreshed = shift.refreshedDaysAgo === undefined || shift.refreshedDaysAgo === null ? null : Number(shift.refreshedDaysAgo);
  if (!Number.isFinite(created) || (refreshed !== null && !Number.isFinite(refreshed))) throw new Error("session-time-travel: days must be numbers");
  const refreshedSql = refreshed === null ? "null" : `(now() - interval '${refreshed} days') at time zone 'UTC'`;
  const [count] = psql(
    `with moved as (update auth.sessions set created_at = now() - interval '${created} days', refreshed_at = ${refreshedSql} ` +
      `where user_id = '${userId}' returning 1) select count(*) from moved`,
  );
  return Number(count);
}
