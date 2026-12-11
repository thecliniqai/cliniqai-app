import type { QuickRegisterValues } from "@/components/clinical/quick-register-form";
import type { NewPatientInput } from "./schema";

const SEX: Record<QuickRegisterValues["sex"], "male" | "female" | "other"> = { M: "male", F: "female", O: "other" };

/**
 * What `QuickRegisterForm` collected, as the input of `registerPatient` (V2-08 08-02, R-12). The date of birth is always sent:
 * a typed date as is; for a typed age the form has already derived it with the server's convention (1 January of the birth
 * year from 2 years up; an exact date for an infant, whose age is entered in months), so the stored date is the same either
 * way and the schema derives the age from it.
 *
 * CLQ-17 (PO D1/D2, 2026-12-11): registration never records an AI objection; a new patient is always "not objected" (sent as an
 * explicit `false`). The objection is set or cleared on the patient record or in the consult header.
 */
export function quickRegisterToPatientInput(values: QuickRegisterValues): NewPatientInput {
  return {
    full_name: values.name,
    phone: values.phone,
    date_of_birth: values.dob,
    sex: SEX[values.sex],
    ai_processing_objected: false,
    // 12A-03: recorded by the registration command as a staff-attested appointment_communications consent (CLQ-17: the box starts
    // ticked; unticked, or absent, records nothing).
    appointment_reminders_consent: values.remindersConsent === true,
  };
}
