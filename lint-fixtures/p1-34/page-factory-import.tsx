import { getSystemDb } from "@/lib/supabase/system";

export default async function Page() {
  const { data } = await getSystemDb("jobs.run").from("tenants").select("id");
  return <p>{data?.length}</p>;
}
