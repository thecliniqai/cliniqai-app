import { getSystemDb } from "../../lib/supabase/system";

export const systemDb = () => getSystemDb("jobs.run");
