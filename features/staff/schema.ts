import { z } from "zod";
import { ASSIGNABLE_ROLES, parseRoleSet, ROLE_ORDER } from "@/lib/permissions";
import type { UserRole } from "@/lib/db/types";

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

const ROLE_ENUM = z.enum(ROLE_ORDER as unknown as [UserRole, ...UserRole[]]);

/**
 * CLQ-19: a stored role set as the database answers it (a valid set: at least one role, no duplicate, owner alone), read in
 * the canonical order (D10: owner, admin, doctor, nurse, receptionist).
 */
export const roleSetSchema = z
  .array(ROLE_ENUM)
  .min(1)
  .transform((roles, c) => {
    const set = parseRoleSet(roles);
    if (!set) {
      c.addIssue({ code: "custom", message: "Invalid role set." });
      return z.NEVER;
    }
    return set;
  });

/**
 * CLQ-19 (D1, D3, D9): the roles the invite form and the role editor may give: any non-empty set of admin, doctor, nurse and
 * receptionist, without duplicates. Owner is never offered (ownership moves only through "Make owner"). Returned in the
 * canonical order.
 */
export const assignableRolesSchema = z
  .array(z.enum(ASSIGNABLE_ROLES, { error: "Please select a valid role." }), { error: "Choose at least one role." })
  .min(1, "Choose at least one role.")
  .max(ASSIGNABLE_ROLES.length, "Choose each role once.")
  .refine((roles) => new Set(roles).size === roles.length, "Choose each role once.")
  .transform((roles) => ASSIGNABLE_ROLES.filter((r) => roles.includes(r)));

/** CLQ-19: the role editor's input. `expectedRoles` is the set the editor showed (the database answers STALE_ROLES when it changed). */
export const setMemberRolesInputSchema = z.object({
  membershipId: z.string().uuid("Select a staff member."),
  roles: assignableRolesSchema,
  expectedRoles: assignableRolesSchema,
});
export type SetMemberRolesInput = z.input<typeof setMemberRolesInputSchema>;

/**
 * V2-11 11-03: the Team settings page (`public.team_page`, migration 000173). Members are active or suspended (never removed); email and last
 * sign-in come from Auth through a definer helper limited to the clinic's own members.
 */
export const teamMemberSchema = z.object({
  id: z.string().uuid(),
  user_id: z.string().uuid(),
  full_name: z.string().nullable(),
  /** The highest of `roles` (D12): display and audit only. */
  role: z.enum(["owner", "admin", "doctor", "receptionist", "nurse"]),
  /** CLQ-19: every role the member holds, canonical order (one badge per role, D10). */
  roles: roleSetSchema,
  status: z.enum(["active", "suspended"]),
  phone: z.string().nullable(),
  qualifications: z.string().nullable(),
  medical_council_reg_no: z.string().nullable(),
  default_specialty: z.string().nullable(),
  created_at: z.string(),
  email: z.string().nullable(),
  last_sign_in_at: z.string().nullable(),
  is_me: z.boolean(),
  /** CLQ-19 D6: a doctor's open work in the clinic (upcoming and today's open visits); 0 without the doctor role. The Make owner warning. */
  open_visits: z.number().int().min(0).default(0),
});
export const teamInvitationSchema = z.object({
  id: z.string().uuid(),
  invited_address: z.string(),
  role: z.enum(["owner", "admin", "doctor", "receptionist", "nurse"]),
  /** CLQ-19 (D9): every role the invitation grants. */
  roles: roleSetSchema,
  expires_at: z.string(),
  created_at: z.string(),
  expired: z.boolean(),
});
export const teamPageSchema = z.object({
  me: z.object({ membership_id: z.string().uuid(), role: z.enum(["owner", "admin", "doctor", "receptionist", "nurse"]), roles: roleSetSchema }),
  /** CLQ-19: the clinic's "owner is a practising doctor" setting (an owner is listed as a doctor only when it is on). */
  owner_practises: z.boolean().default(true),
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
