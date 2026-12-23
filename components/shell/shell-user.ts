import type { UserRole } from "@/lib/db/types";

/** The signed-in member as the shell shows it (resolved by the server layout from the session, never the client). */
export interface ShellUser {
  email: string;
  /** CLQ-40: the member's full name (the bootstrap's profile); the shell shows it, else the email. */
  name?: string | null;
  /** CLQ-19: every role the member holds, in the fixed display order (D10). Display and navigation only. */
  roles: readonly UserRole[];
}

/** Two letters for the avatar ("TE" for test@…); "?" when there is nothing to show. */
export function initialsOf(email: string): string {
  const letters = email.replace(/[^A-Za-z]/g, "").slice(0, 2).toUpperCase();
  return letters || "?";
}

/** CLQ-40: what the shell calls the user: the full name, else the email. */
export function shellUserLabel(user: Pick<ShellUser, "email" | "name">): string {
  return user.name?.trim() || user.email;
}

/** Two letters for the avatar from the full name ("Sameer Kulkarni" -> "SK", a leading "Dr." skipped), else from the email. */
export function shellUserInitials(user: Pick<ShellUser, "email" | "name">): string {
  const words = (user.name ?? "")
    .trim()
    .split(/\s+/)
    .filter((w) => /\p{L}/u.test(w) && !/^(?:dr\.?|doctor)$/i.test(w));
  if (words.length === 0) return initialsOf(user.email);
  const first = /\p{L}/u.exec(words[0])![0];
  const last = words.length > 1 ? /\p{L}/u.exec(words[words.length - 1])![0] : "";
  return (first + last).toUpperCase();
}
