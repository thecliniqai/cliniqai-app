"use server";
// Semgrep fixture (V2-14 14-02): `semgrep --test` checks every `ruleid:` line matches and every `ok:` line does not.

// ruleid: server-action-override-param
export async function saveNote(visitId: string, tenantIdOverride: string) {
  return { visitId, tenantIdOverride };
}

// ruleid: server-action-override-param
export async function listRows(input: { q: string }, db: SupabaseClient) {
  return { input, db };
}

// ruleid: server-action-override-param
export const markDone = async (id: string, actorSession: Session) => {
  return { id, actorSession };
};

// ok: server-action-override-param
export async function saveVitals(visitId: string, input: { pulse: number }) {
  return { visitId, input };
}

// V2-14 F-6 (L2): tenant and actor parameters, plain and destructured.
// ruleid: server-action-override-param
export async function listForClinic(tenantId: string, q: string) {
  return { tenantId, q };
}

// ruleid: server-action-override-param
export async function closeVisit({ visitId, tenantId }: { visitId: string; tenantId: string }) {
  return { visitId, tenantId };
}

// ruleid: server-action-override-param
export async function renameClinic({ tenant_id: clinic, name }: { tenant_id: string; name: string }) {
  return { clinic, name };
}

// ruleid: server-action-override-param
export const assignTo = async ({ userId }: { userId: string }) => {
  return { userId };
};

// ok: server-action-override-param
export async function closeOwnVisit({ visitId, reason }: { visitId: string; reason: string }) {
  return { visitId, reason };
}
