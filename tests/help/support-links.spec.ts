/**
 * /help (V2-15 15-06, D-10): the support links parser and the role guides.
 * - supportLinks turns `public.help_support()`'s answer into links only for a well-formed e-mail, an E.164 phone and a mailto: or https:// feedback
 *   link; anything else (javascript:, data:, http:, markup, an unexpected key, NULL) is "not set", never an href.
 * - guidesForRoles gives each held role's guide once, owner and admin sharing one, in the canonical role order (CLQ-19).
 */
import { describe, expect, it } from "vitest";
import { NO_SUPPORT, supportLinks } from "@/app/(dashboard)/help/support-links";
import { guidesForRoles } from "@/app/(dashboard)/help/guides";

const row = (over: Partial<Record<"support_email" | "support_phone" | "uat_feedback_url", string | null>> = {}) => ({
  support_email: "support@example.test",
  support_phone: "+919000001506",
  uat_feedback_url: "https://wa.me/919000001506",
  ...over,
});

describe("supportLinks", () => {
  it("links a valid e-mail, phone and WhatsApp feedback link (external, new tab)", () => {
    expect(supportLinks(row())).toEqual({
      email: { text: "support@example.test", href: "mailto:support@example.test" },
      phone: { text: "+91 90000 01506", href: "tel:+919000001506" },
      feedback: { href: "https://wa.me/919000001506", external: true, label: "Send feedback on WhatsApp" },
    });
  });

  it("a mailto: feedback link stays in the tab; another https link is a feedback form", () => {
    expect(supportLinks(row({ uat_feedback_url: "mailto:feedback@example.test?subject=UAT" })).feedback).toEqual({
      href: "mailto:feedback@example.test?subject=UAT",
      external: false,
      label: "Send feedback by e-mail",
    });
    expect(supportLinks(row({ uat_feedback_url: "https://forms.example.test/uat" })).feedback?.label).toBe("Open the feedback form");
  });

  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<b>x</b>",
    "http://example.test/form",
    'https://example.test/"><script>',
    "https://localhost",
    " https://wa.me/919000001506",
    `https://example.test/${"a".repeat(500)}`,
  ])("never links the feedback value %j", (url) => {
    expect(supportLinks(row({ uat_feedback_url: url })).feedback).toBeNull();
  });

  it("a malformed e-mail or phone is not set", () => {
    const out = supportLinks(row({ support_email: "not-an-email", support_phone: "09000001506" }));
    expect(out.email).toBeNull();
    expect(out.phone).toBeNull();
  });

  it("NULL (not an active member), an extra key or a wrong type gives nothing", () => {
    expect(supportLinks(null)).toEqual(NO_SUPPORT);
    expect(supportLinks({ ...row(), api_v1_enabled: true })).toEqual(NO_SUPPORT);
    expect(supportLinks({ ...row(), support_phone: 919000001506 })).toEqual(NO_SUPPORT);
    expect(supportLinks(row({ support_email: null, support_phone: null, uat_feedback_url: null }))).toEqual(NO_SUPPORT);
  });
});

describe("guidesForRoles", () => {
  const ids = (roles: Parameters<typeof guidesForRoles>[0]) => guidesForRoles(roles).map((g) => g.id);

  it("one guide per single role; owner and admin share the owner guide", () => {
    expect(ids(["owner"])).toEqual(["owner"]);
    expect(ids(["admin"])).toEqual(["owner"]);
    expect(ids(["doctor"])).toEqual(["doctor"]);
    expect(ids(["receptionist"])).toEqual(["receptionist"]);
    expect(ids(["nurse"])).toEqual(["nurse"]);
  });

  it("several roles: each guide once, canonical order", () => {
    expect(ids(["receptionist", "nurse"])).toEqual(["nurse", "receptionist"]);
    expect(ids(["doctor", "admin"])).toEqual(["owner", "doctor"]);
    expect(ids(["owner", "admin"])).toEqual(["owner"]);
  });
});
