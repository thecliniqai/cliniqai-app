/**
 * English UI copy (V2-03 03-12a). Plain data, client-safe. The auth error catalogue (`features/auth/errors.ts`,
 * AUTH_REDESIGN §4.2) reads its fixed messages from here; no Supabase `error.message` is ever shown (AD-7).
 */
export const en = {
  auth: {
    errors: {
      // Sign-in: one message for a wrong password, an unknown email and an unconfirmed email (no account enumeration).
      invalid_credentials: "Email or password is incorrect",
      email_not_confirmed: "Email or password is incorrect",
      // A00-4: both GoTrue rate-limit codes (HTTP 429) get the same "wait a minute" message.
      over_request_rate_limit: "Too many attempts, please wait a minute",
      over_email_send_rate_limit: "Too many attempts, please wait a minute",
      otp_expired: "Code is wrong or expired",
      weak_password: "Choose a stronger password of at least 10 characters",
      same_password: "Choose a different password",
      captcha_failed: "We couldn't verify this request. Try again.",
      current_password_required: "Enter your current password",
      current_password_invalid: "Your current password is incorrect",
      user_already_exists: "We couldn't complete this request. Try signing in instead.",
      otp_disabled: "Sign-in with a code is not available. Use your password.",
      signup_disabled: "New accounts can't be created here. Ask your clinic for an invitation.",
      session_not_found: "Your session has ended. Please sign in again.",
      // App codes.
      pwned_password: "This password has appeared in a data breach. Choose a different one.",
      reauth_required: "For your security, please sign in again before changing your password.",
      generic: "Something went wrong, please try again",
    },
    flows: {
      sign_in_failed: "Sign-in failed, try again",
      reset_request_failed: "We couldn't send the code, try again",
      reset_failed: "We couldn't reset your password, try again",
      // 09E-02 (staging finding, 2026-11-23): the save's answer never arrived and the session check could not tell either way, so the
      // page does not claim a failure.
      reset_unconfirmed: "We couldn't confirm that your password was changed. Try signing in with your new password. If that doesn't work, request a new code.",
      // Shown while the page checks (session probe, then one retry) after the save's answer did not arrive.
      reset_checking: "Checking whether your password was saved…",
      change_failed: "We couldn't change your password, try again",
      reset_session_stale: "This reset has expired. Request a new code and try again.",
      // 03-13a (M-EMAILCAP): GoTrue refused to send (per-address interval or the project-wide email cap).
      reset_send_limited: "We can't send a code right now. Try again later.",
      // 03-13a (ruling R-35): a reset ends signed out.
      reset_done: "Your password was changed. Sign in with your new password.",
    },
    // 03-12c (C43): the Cloudflare Turnstile check on sign-in and the reset request.
    captcha: {
      label: "Security check",
      loading: "Loading the security check…",
      required: "Complete the security check, then try again.",
      failed: "The security check failed. Reload the page and try again.",
      expired: "The security check expired and is refreshing. Try again in a moment.",
      unavailable: "The security check could not load. Check your connection and reload the page.",
    },
    changePassword: {
      success: "Password changed. Other devices were signed out.",
      successOthersRemain: "Password changed, but we could not sign out your other devices.",
    },
    // V2-05 05-07b (AUTH-06): the /join page and invite acceptance. Fixed texts only; never database or provider text.
    invite: {
      title: "Join your clinic",
      intro: "Accept your invitation to the clinic team on ClinicOS.",
      incomplete: "This invitation link is incomplete. Ask your clinic to send it again.",
      not_found: "This invitation link is not valid. Ask your clinic to send a new one.",
      expired: "This invitation has expired. Ask your clinic to send a new one.",
      revoked: "This invitation has been withdrawn. Ask your clinic for a new invite.",
      used: "This invitation has already been used. Sign in to continue.",
      sign_in_to_accept: "Already have a ClinicOS account? Sign in, then open this link again to accept.",
      set_password_intro: "New to ClinicOS? Choose a password to create your account and join the clinic.",
      account_exists: "An account already exists for this address. Sign in, then open this link again to accept.",
      email_mismatch: "This invitation was sent to a different email address. Sign in with that address to accept it.",
      already_member: "You are already a member of this clinic.",
      captcha_unconfigured: "Invitation sign-up is not available right now. Ask your clinic to contact support.",
      accepted: "Your account is ready. Sign in with your new password.",
      accept_failed: "We couldn't accept this invitation. Try again.",
    },
    // V2-13b 13B-02 (AUTH-07, AUTH §3.1): owner signup. One code-step text whatever the address's state (enumeration).
    signup: {
      title: "Create your clinic account",
      intro: "For clinic owners. Staff join through an invitation from their clinic.",
      code_sent: "If this address can be used, we've emailed an 8-digit code to it. It can take a minute to arrive.",
      code_title: "Check your email",
      code_invalid: "That code is not right or has expired. Check the email or send a new code.",
      verify_limited: "Too many code attempts for this address. Wait 15 minutes, then try again.",
      check_form: "Check the form and try again",
      failed: "We couldn't finish creating your account. Try again.",
      session_lost: "Your sign-up session ended. Enter the code again or start over.",
      terms_required: "Accept the Terms of Service to continue",
      privacy_notice:
        "Your name, email and phone are used to run your ClinicOS account and to send you service and billing notices. See the Privacy notice for how long we keep them and your rights.",
      have_account: "Already have an account?",
      new_clinic: "New clinic? Create an account",
    },
  },
  // V2-05 05-10b (SUB-02, SUB §7.2 item 3): the functional locked and onboarding pages (styled in V2-13b, SUB-08).
  // Fixed texts only. Times are shown in IST (SUB §10.3).
  subscription: {
    status: {
      incomplete: "Setup incomplete",
      trialing: "Free trial",
      active: "Active",
      past_due: "Payment due",
      expired: "Expired",
      archived: "Archived",
      purged: "Closed",
    },
    locked: {
      title: "Your clinic's access is paused",
      intro: "The subscription for this clinic is not active, so the clinic's records can't be opened right now.",
      clinic: "Clinic",
      status: "Subscription status",
      access_ended: "Access ended",
      unknown: "Not available",
      data_safe: "Your clinic's data is safe. Nothing has been deleted.",
      renewal: "Renewal and data export will open on this page soon.",
    },
    locked_staff: {
      title: "Your clinic's subscription is inactive",
      body: "Your clinic's subscription is inactive; contact the owner.",
      clinic: "Clinic",
    },
    onboarding: {
      title: "Finish setting up your clinic",
      clinic: "Clinic",
      owner_body: "Your clinic has been created. Billing setup will open on this page soon; your clinic's pages open once it is done.",
      staff_body: "Your clinic is still being set up. Contact the owner.",
    },
    // V2-13b 13B-02 (SUB §5.1, §5.4): billing profile and the trial checkout. Prices always as "₹1,499 + GST".
    checkout: {
      profile_title: "Billing details",
      profile_intro: "Used on your GST invoices. You can change them later in Settings.",
      profile_invalid: "Check the billing details and try again.",
      profile_changed: "These details were changed elsewhere. The page has the latest version; check and save again.",
      branches_question: "Do you have, or plan to open, other branches?",
      trial_title: "Start your free trial",
      trial_body:
        "₹5 is verified and refunded. Nothing is charged before {date}. Then ₹1,499 + GST ({charge}) per month via UPI AutoPay or card. Cancel anytime.",
      no_trial_body: "Your plan starts today: ₹1,499 + GST ({charge}) per month via UPI AutoPay or card. Cancel anytime.",
      start_trial: "Start free trial",
      start_plan: "Set up AutoPay",
      confirming: "Confirming your AutoPay…",
      confirming_body: "We're confirming your AutoPay with the bank; this page updates automatically.",
      try_again: "Try again",
      signup_closed_title: "Sign-ups open soon",
      signup_closed_body: "Your clinic is saved. We'll email you when new clinics can start their trial.",
      owner_only: "Only the clinic owner can set up billing.",
      verify_failed: "We couldn't confirm this payment. If money was debited, this page confirms it within a few minutes.",
      unavailable: "Billing is not available right now. Try again in a few minutes.",
      failed: "Something went wrong. Try again.",
      // 13B-05
      cancel_unavailable: "This subscription can't be cancelled now. Reload the page and try again.",
      cancelled: "Cancelled. You will not be charged again; access continues until the date shown.",
      mode_unavailable: "This change is not available for the current plan state. Reload the page and try again.",
    },
    // V2-13b 13B-06 (SUB §14.5, §14.6; SUB-COUPON-07): the code field and the coupon lines. Never the code itself.
    coupon: {
      field_label: "Offer code (optional)",
      field_help: "If you have a code, enter it before you start.",
      apply: "Check code",
      invalid: "This code can't be used",
      already_used: "You have already used this offer",
      applied_label: "Offer",
      remove: "Remove code",
      free_cycles: "{n} free months after your trial. First debit {amount} on {date}, then ₹1,499 + GST per month. Cancel anytime.",
      trial_extension: "{n} more free trial days. First debit {amount} on {date}, then ₹1,499 + GST per month. Cancel anytime.",
      uat: "Free during the pilot until {date}, then ₹1,499 + GST per month. Cancel anytime.",
      discount_once: "Your first month at {taxable} + GST, then ₹1,499 + GST. First debit {amount} on {date}.",
      discount_repeating: "{n} months at {taxable} + GST, then ₹1,499 + GST. First debit {amount} on {date}.",
      discount_forever: "{taxable} + GST per month. First debit {amount} on {date}.",
      free_until: "Free until {date} ({name})",
      discount_progress: "Discount {used} of {total} ({name})",
      discount_forever_line: "Discount applied every month ({name})",
      reconfirm_title: "Re-confirm AutoPay to apply your offer",
      reconfirm_body: "An offer was added to your clinic. Re-confirm your AutoPay once to apply it; nothing is charged now.",
      reconfirm_button: "Re-confirm AutoPay",
      cancel_forfeit: "Free months or discounts not used yet end with your access, unless you resume before then.",
      change_method_forfeit: "Changing the payment method ends the remaining discounted months of your offer.",
      resume_forfeit: "Resuming starts a new AutoPay: the remaining discounted months of your offer end.",
    },
    not_member: {
      title: "You're not a member of any clinic",
      body: "Ask your clinic for an invite, or contact support.",
    },
    sign_out: "Sign out",
  },
} as const;
