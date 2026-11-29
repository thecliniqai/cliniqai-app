"use server";
import { getSystemDb } from "@/lib/supabase/system";

export async function listEveryClinicsPatients() {
  return getSystemDb("jobs.run").from("patients").select("id");
}
