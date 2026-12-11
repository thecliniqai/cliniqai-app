import { notFound } from "next/navigation";
import { requireServiceContext } from "@/lib/auth/context";
import { getActiveMembership } from "@/lib/auth/tenant";
import { redirectIfTenantLocked, redirectIfUnauthenticated, withPageAuth } from "@/lib/auth/page";
import { decodeCursor } from "@/lib/pagination/keyset";
import { hasPerm } from "@/lib/permissions";
import { Alert } from "@/components/ui/alert";
import { readPatientDocuments } from "@/features/patients/profile-service";
import { DocumentsTab } from "@/components/patients/profile/documents-tab";

type Params = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function notice() {
  return <Alert tone="info">Documents are available to clinical staff only.</Alert>;
}

/** The record's Documents tab (V2-11 11-02, D-5): one `public.patient_documents_page` read (labs:view; other roles read a notice, no call). */
async function PatientDocumentsPage(props: { params: Promise<{ id: string }>; searchParams: Promise<Params> }) {
  const [{ id }, params] = await Promise.all([props.params, props.searchParams]);
  let result: { pageNumber: number; read: Awaited<ReturnType<typeof readPatientDocuments>> } | null = null;
  try {
    const membership = await getActiveMembership();
    if (!hasPerm(membership.roles, "labs:view")) return notice();
    const ctx = await requireServiceContext("labs:view");
    const cursor = decodeCursor(first(params.cursor));
    const pageNumber = cursor ? Math.min(Math.max(1, Number.parseInt(first(params.page) ?? "1", 10) || 1), 100_000) : 1;
    result = { pageNumber, read: await readPatientDocuments(ctx, id, cursor) };
  } catch (err) {
    redirectIfUnauthenticated(err);
    await redirectIfTenantLocked(err);
    throw err;
  }
  if (!result) return notice();
  const { pageNumber, read } = result;
  if (read.ok && read.value === null) notFound();
  return <DocumentsTab key={first(params.cursor) ?? "first"} pageNumber={pageNumber} data={read.ok ? read.value : null} error={read.ok ? null : read.error.message} />;
}

export default withPageAuth(PatientDocumentsPage);
