import { redirect } from "next/navigation";

/** V2-10 10-05: the register is the collections page (it used to send to the daily summary at /billing/reports). */
export default function BillingRegisterRedirect() {
  redirect("/billing/collections");
}
