const { getSystemDb } = require("@/lib/supabase/system");

export const systemDb = () => getSystemDb("jobs.run");
