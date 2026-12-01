# Runbook: platform admin break-glass (lost authenticator)

V2-13c plan 13C-01 step 5 (AUTH-08 platform side; AUTH_REDESIGN §4.6; threat T-13C-07). Used when the **only** platform
admin can no longer produce a TOTP code (both authenticators lost). The portal (`/platform`) needs an `aal2` session and
two verified TOTP factors; a platform admin cannot reset their own factors from the app, and there is no second admin.

Rules: synthetic data only in drills; nothing from this runbook goes into chat, email or tickets except the audit row's id.
The Supabase organisation itself is protected by its own MFA (a separate device from the app authenticators).

## 1. Remove the factors (dashboard first)

1. Sign in to the Supabase dashboard (organisation MFA) and open the **production** project.
2. Authentication → Users → find the admin identity by its UUID (from the password manager note) → **Factors** → delete each
   TOTP factor.
3. If the dashboard cannot delete factors, use the SQL editor (connects as `postgres`). Whether `postgres` may still delete from
   `auth.mfa_factors` after the April 2025 auth-schema restrictions is unconfirmed; if the statement is refused, the dashboard
   path is the only one:

   ```sql
   delete from auth.mfa_factors where user_id = '<admin-user-uuid>';
   ```

## 2. Record it (same SQL editor session)

`platform_audit_log` is append-only for every API role; `postgres` writes the row by hand:

```sql
insert into public.platform_audit_log (actor_id, channel, action, target_tenant_id, payload)
values ('<admin-user-uuid>', 'sql', 'platform.mfa_break_glass', null,
        jsonb_build_object('reason', 'both authenticators lost', 'factors_removed', <n>));
select id, occurred_at from public.platform_audit_log where action = 'platform.mfa_break_glass' order by occurred_at desc limit 1;
```

## 3. Enrol two new factors

1. Sign in to the app with the admin password (`/login?next=/platform`). The portal opens the MFA page.
2. **Set up** → scan the QR with the phone authenticator → code → **Turn on** ("Phone").
3. **Set up** again → scan with the backup authenticator on a different device → code → **Turn on** ("Backup").
4. The portal opens on the clinic list. Sign out and in once more to confirm the code prompt works.

## 4. Revoke if compromised

If the identity itself may be compromised (not just the devices): revoke it (`update public.platform_admins set revoked_at =
now() where user_id = '<uuid>'`, audited by trigger), rotate the password, create a new dedicated identity
(`docs/runbooks/platform-admin-bootstrap.md`) and bootstrap it.

## Drill

A 15-minute local drill runs the same steps against the local stack (loopback only):

```sh
npx tsx scripts/platform/break-glass-drill.ts --local
```

It creates a synthetic admin with two verified factors, deletes the factors as `postgres`, writes the audit row by hand, checks
`platform.whoami()` reports zero factors (the portal would show the MFA page), and removes its data. The PO repeats the
dashboard path once on production (V2-15 plan 15-02, `platform-admin-bootstrap.md` section 4).
