import { describe, it, expect } from "vitest";
import { buildPatientSearchFilter } from "@/features/patients/service";

describe("Flexible Phone Search Normalization (D-06, D-07 / Plan 05.2-03)", () => {
  describe("buildPatientSearchFilter (Query Normalization & Filter Construction)", () => {
    it("returns empty string for empty or whitespace-only queries", async () => {
      expect(await buildPatientSearchFilter("")).toBe("");
      expect(await buildPatientSearchFilter("   ")).toBe("");
      expect(await buildPatientSearchFilter(" ,()  ")).toBe("");
      // 06-09c (IND L-4): LIKE wildcards, PostgREST's `*` and the escape character are not part of a query.
      expect(await buildPatientSearchFilter("%%")).toBe("");
      expect(await buildPatientSearchFilter("_*\\")).toBe("");
      const filter = await buildPatientSearchFilter("Ra%m_e*sh");
      const patterns = [...filter.matchAll(/\.ilike\.%([^,]*)%/g)].map((m) => m[1]);
      expect(patterns.length).toBeGreaterThan(0);
      for (const p of patterns) expect(p).not.toMatch(/[%_*\\]/);
      expect(filter).toContain("full_name.ilike.%Ra m e sh%");
    });

    it("includes both bare digits and +91 prefix when searching bare 10-digit number", async () => {
      const filter = await buildPatientSearchFilter("9876543210");
      expect(filter).toContain("phone.ilike.%9876543210%");
      expect(filter).toContain("phone.ilike.%+919876543210%");
      expect(filter).toContain("full_name.ilike.%9876543210%");
      expect(filter).toContain("abha_id.ilike.%9876543210%");
    });

    it("includes +91 prefix when searching partial numeric substring (>= 3 digits)", async () => {
      const filter = await buildPatientSearchFilter("98765");
      expect(filter).toContain("phone.ilike.%98765%");
      expect(filter).toContain("phone.ilike.%+9198765%");
      expect(filter).toContain("full_name.ilike.%98765%");
    });

    it("extracts digits and matches bare and +91 for formatted phone numbers (e.g. 98765-43210)", async () => {
      const filter = await buildPatientSearchFilter("98765-43210");
      expect(filter).toContain("phone.ilike.%9876543210%");
      expect(filter).toContain("phone.ilike.%+919876543210%");
    });

    it("handles inputs with spaces and international formatting (+91 98765 43210)", async () => {
      const filter = await buildPatientSearchFilter("+91 98765 43210");
      expect(filter).toContain("phone.ilike.%9876543210%");
      expect(filter).toContain("phone.ilike.%+919876543210%");
    });

    it("does not add spurious +91 phone clauses for non-numeric queries", async () => {
      const filter = await buildPatientSearchFilter("Ramesh");
      expect(filter).toContain("full_name.ilike.%Ramesh%");
      expect(filter).toContain("phone.ilike.%Ramesh%");
      expect(filter).toContain("abha_id.ilike.%Ramesh%");
      expect(filter).not.toContain("+91");
    });

    it("does not add +91 phone clauses when digits are fewer than 3", async () => {
      const filter = await buildPatientSearchFilter("98");
      expect(filter).toBe("full_name.ilike.%98%,phone.ilike.%98%,abha_id.ilike.%98%");
      expect(filter).not.toContain("+91");
    });

    it("sanitizes delimiters like commas and parentheses to prevent PostgREST injection", async () => {
      const filter = await buildPatientSearchFilter("Ramesh, (98765)");
      expect(filter).not.toContain("(");
      expect(filter).not.toContain(")");
      expect(filter).toContain("phone.ilike.%+9198765%");
    });
  });
  // V2-11 11-01: the visits register's patient search is in SQL now (public.visits_page, migration 000171): its mobile-digit, name and ABHA
  // matching is asserted in supabase/tests/database/registers.test.sql (parity with this service's old query and the digits-only rule).
});
