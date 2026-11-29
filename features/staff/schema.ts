import { z } from "zod";

/**
 * AUTH-05 staff removal input (V2-05 05-05). The clinic is never an input: `remove_member` takes it from the target
 * row and refuses anything outside the caller's active clinic. The reason is kept in the audit row (≤ 500 chars, no
 * control characters; the RPC re-checks both).
 */
export const removeStaffSchema = z.object({
  membershipId: z.string().guid("Select a staff member to remove."),
  reason: z
    .string()
    .trim()
    .min(1, "Give a reason for removing this staff member.")
    .max(500, "Keep the reason under 500 characters.")
    .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), "The reason contains characters that are not allowed."),
});

export type RemoveStaffInput = z.infer<typeof removeStaffSchema>;

/**
 * V2-11 11-03: the Team settings page (`public.team_page`, migration 000153). Members are active or suspended (never removed); email and last
 * sign-in come from Auth through a definer helper limited to the clinic's own members.
 */
export const teamMemberSchema = z.object({
  id: z.string().uuid(),
  user_id: z.string().uuid(),
  full_name: z.string().nullable(),
  role: z.enum(["owner", "admin", "doctor", "receptionist", "nurse"]),
  status: z.enum(["active", "suspended"]),
  phone: z.string().nullable(),
  qualifications: z.string().nullable(),
  medical_council_reg_no: z.string().nullable(),
  default_specialty: z.string().nullable(),
  created_at: z.string(),
  email: z.string().nullable(),
  last_sign_in_at: z.string().nullable(),
  is_me: z.boolean(),
});
export const teamInvitationSchema = z.object({
  id: z.string().uuid(),
  invited_address: z.string(),
  role: z.enum(["owner", "admin", "doctor", "receptionist", "nurse"]),
  expires_at: z.string(),
  created_at: z.string(),
  expired: z.boolean(),
});
export const teamPageSchema = z.object({
  me: z.object({ membership_id: z.string().uuid(), role: z.enum(["owner", "admin", "doctor", "receptionist", "nurse"]) }),
  members: z.array(teamMemberSchema),
  invitations: z.array(teamInvitationSchema),
  versions: z.record(z.string(), z.number()).nullable(),
});
export type TeamMember = z.infer<typeof teamMemberSchema>;
export type TeamInvitation = z.infer<typeof teamInvitationSchema>;
export type TeamPage = z.infer<typeof teamPageSchema>;

export const membershipIdInputSchema = z.object({ membershipId: z.string().uuid("Select a staff member.") });
export const transferOwnershipInputSchema = z.object({
  membershipId: z.string().uuid("Select the admin who becomes an owner."),
  stepDown: z.boolean(),
});
