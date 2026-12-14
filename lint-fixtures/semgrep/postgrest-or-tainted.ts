// Semgrep fixture (V2-14 F-6).
export function filters(query: Query, doctorId: string, ids: string[]) {
  const filter = `doctor_id.eq.${doctorId},doctor_id.is.null`;
  // ruleid: postgrest-or-tainted
  query.or(filter);

  const joined = ids.map((id) => `id.eq.${id}`).join(",");
  // ruleid: postgrest-or-tainted
  query.or(joined);

  const concat = "patient_id.eq." + doctorId;
  // ruleid: postgrest-or-tainted
  query.or(concat);

  const fixed = "doctor_id.is.null,status.eq.open";
  // ok: postgrest-or-tainted
  query.or(fixed);

  // ok: postgrest-or-tainted
  query.or("doctor_id.is.null,status.eq.open");

  // ok: postgrest-or-tainted
  query.or(`doctor_id.eq.${doctorId}`);
}

export function concatenated(query: Query, startIso: string, endIso: string) {
  query.or(
    // ruleid: postgrest-or-tainted
    `and(scheduled_at.gte.${startIso},scheduled_at.lt.${endIso}),` +
      `and(scheduled_at.is.null,created_at.gte.${startIso})`
  );
}
