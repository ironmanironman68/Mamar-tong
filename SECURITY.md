# Mamar Tong — Security Audit Report

**Date:** 2026-12-28
**Scope:** website source (`index.html`, `css/styles.css`, `js/app.js`,
`js/config.js`), Supabase schema + all migrations, the `username-login`
Edge Function, live site https://mamar-tong.vercel.app and GitHub Pages,
Supabase REST/RPC/Storage APIs (unauthenticated tests with only the public
anon/publishable key — no user login, no brute force, no real user data
accessed).

**Headline: no critical or high-severity vulnerabilities were found.**
No exposed secret keys. Anonymous visitors cannot read any table, call
admin functions, or list/download storage files. The fixes below are
hardening: security headers, error-message sanitization, upload
magic-byte checks, an admin audit log, and extra rate limits.

## Findings by severity

| Severity | Count | Summary |
|---|---|---|
| Critical | 0 | — |
| High | 0 | — |
| Medium | 3 | No security headers live (clickjacking/sniffing); raw DB errors shown in UI; per-type upload size only enforced client-side |
| Low | 7 | Post reactions had no rate limit; post/reaction immutable fields rewritable; report target inconsistency; conversation-creation spam; filename extension trusted; private previews in sessionStorage; inline `onerror` blocked by CSP (broken fallback) |
| Pass | — | Secret scanning, anon API denial, admin RPC denial, IDOR (anon), RLS design, XSS escaping, CSRF model, password hashing, dependency version |

All medium/low items above were **fixed in this audit** (see "Fixes
applied"). Remaining items are owner settings in Supabase (manual steps).

---

## Checklist results

### 1. Error Handling, Logging & Security Auditing — FIXED (was Medium/Low)
- **Was:** `friendlyError()` returned raw database/API error messages to
  the UI, which can leak schema details; `console.error(error)` dumped
  raw errors.
- **Now:** unknown errors show a generic "Something went wrong"; known
  cases (rate limit, weak password, network, duplicate username) keep
  helpful text. A `logError()` helper logs only the error message with a
  `[mamar-tong]` prefix; global `error`/`unhandledrejection` handlers
  capture client failures. Passwords/tokens/message content are never
  logged.
- **Audit log added:** new `admin_audit_log` table (migration
  `20261228_security_hardening.sql`). Every admin report decision and
  every `is_admin` grant/revoke is recorded with actor + timestamp.
  Nobody can read/write it via the API; admins read it through
  `admin_list_audit_log()` (checks `is_admin()`).
- **Where Iron checks security events:** Supabase Dashboard →
  Authentication → Logs (failed logins, signups), Edge Functions →
  username-login → Logs, and Table Editor → `admin_audit_log` (or the
  admin RPC). There is no third-party error tracker (no data leaves to
  anyone else); add Sentry later only if wanted.

### 2. Sensitive Data Protection — PASS with one fix
- Emails are never exposed: profiles table has no email column;
  username→email lookup happens only inside the Edge Function, which
  returns only session tokens. Admin RPCs return no emails.
- Presence (`last_active_at`/`show_active`) is not selectable via the
  API (column grants); `get_presence()` is reciprocal and caps at 48h.
- **Fix:** Inbox/Notifications page HTML (private message previews) is
  no longer persisted to `sessionStorage`; memory-only cache. Home/
  Friends still cache for speed. Cache is per-user and cleared on
  logout/user switch.
- Session tokens live in `localStorage` (Supabase default). Any XSS
  would be able to read them — which is why the strict CSP (below)
  matters. Residual risk accepted for a friends-only site; documented.

### 3. Secure File Uploads & Storage — FIXED (was Medium/Low)
- Buckets `post-media`, `chat-media`, `profile-media` are **private**;
  files are shown via 1-hour signed URLs. Storage RLS: upload only to
  your own folder (chat: only into a conversation you belong to); read
  post media only if the post is readable (friends-only stays
  friends-only); read chat media only if you may read the message
  (joined-at history rule); delete only your own. SVG is not an allowed
  type anywhere (no stored-XSS via SVG).
- **Was:** bucket ceiling is 50 MB for all types, so a direct API caller
  could upload a 50 MB "image" (client cap is 10 MB); the stored file
  extension came from the user's filename (`photo.html` risk); declared
  MIME type was trusted.
- **Now:** client verifies **magic bytes** match the declared type
  (JPEG/PNG/WebP/GIF/MP4/MOV/WebM/OGG/MP3/WAV/M4A) for post/chat media
  and profile/cover photos; extension is derived from MIME type only.
  Server-side storage trigger enforces per-type size ceilings
  (image/audio/profile 10 MB, video 50 MB), extension↔MIME agreement,
  and max 30 uploads/minute/account.
- Signed URLs expire in 1 hour; anyone holding a signed URL can view
  that one file until expiry (normal trade-off; do not share them).
- Residual: a determined member can still upload valid media up to the
  caps; free storage is 1 GB total — watch usage (manual steps).

### 4. Rate Limiting & Brute-Force Protection — PASS + additions
- DB triggers: posts 10/min, comments 30/min, messages 60/min, friend
  requests 20/min, reports 10/min, message reactions 60/min, comment
  reactions 60/min, heartbeat write throttle 20s.
- **Added:** post reactions 60/min (was missing), conversation creation
  20/hour/account, storage uploads 30/min/account.
- Login: Supabase Auth rate limits apply to email login and (through
  `signInWithPassword`) username login; the Edge Function adds an
  in-memory brake (20 tries / 5 min / IP) and a 300 ms delay on failure.
  Generic error for unknown username vs wrong password (verified live,
  identical response). Captcha is available in Supabase if spam appears
  (manual step).
- `username_available` is intentionally public (signup form) and reveals
  only whether a username exists — usernames are public on the site
  anyway. It reveals no email or profile data.

### 5. XSS, CSRF & Clickjacking — FIXED headers (was Medium)
- **XSS:** every user-controlled value interpolated into HTML goes
  through `esc()` (names, bios, posts, comments, nicknames, group
  names, filenames, search queries, report text, admin data). Toasts use
  `textContent`. No `eval`/`new Function`/`document.write`. PostgREST
  search filters sanitize `%,_()\` and LIKE wildcards. Mention
  highlighting runs after escaping.
- **Fix:** the preset-avatar `onerror="this.remove()"` inline handler
  was blocked by the CSP (fallback silently broken); replaced with a
  delegated capture-phase error listener.
- **CSP:** meta CSP already restricted scripts to self + one hashed
  inline theme script + jsDelivr, connections to Supabase only. Added
  `object-src 'none'`, `worker-src`, `manifest-src`, and a referrer
  meta. `style-src 'unsafe-inline'` remains (inline style attributes
  for avatar/cover colors; colors are DB-checked hex values).
- **Clickjacking/headers:** live site previously sent **no**
  X-Frame-Options/CSP header (only HSTS from Vercel). New `vercel.json`
  sends CSP with `frame-ancestors 'none'`, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy`,
  `Permissions-Policy` (microphone self-only for voice messages; camera/
  geolocation/payment/usb off), HSTS, and COOP. **GitHub Pages cannot
  set headers** — the meta CSP still applies there, but clickjacking
  protection is Vercel-only; share the Vercel link.
- **CSRF:** the API uses bearer tokens (Authorization header), not
  cookies, so classic CSRF does not apply. The Edge Function checks
  Origin against an allowlist. Form posts are same-page JS only.

### 6. Authorization & RBAC — PASS + audit log
- Roles: anonymous (nothing), member, admin (`profiles.is_admin`).
  `is_admin` cannot be set via the API: column grants exclude it and a
  trigger blocks non-privileged changes. Every `admin_*` RPC checks
  `is_admin()` server-side; admin UI visibility is cosmetic only.
- **Live test:** anon calls to `admin_overview`, `admin_list_users`,
  `admin_list_reports`, `admin_set_report_status` all returned
  **401 permission denied**.
- Group rules enforced in RPCs: only members rename/theme/nickname;
  only the creator removes members; anyone may leave.

### 7. Input Validation & SQL Injection — PASS
- All queries go through PostgREST/Supabase client with bound parameters;
  no string-built SQL in the client. RPCs are plpgsql with typed args.
- DB check constraints on lengths/formats everywhere (username pattern,
  content caps, reaction/theme/visibility enums, media path shape,
  nickname/group-name caps, report reason). Server forces `created_at`.
- **Added:** immutable-field guards (post author/time/id; reaction
  post/user/time) and report consistency (reported user must be the
  reported post's author when both are given).

### 8. Database Security & Access Control — PASS
- RLS enabled on every table; anon has **no table grants at all**.
  **Live test:** anon `select` on profiles, posts, messages,
  notifications, reports, conversations, conversation_members,
  friendships, comments, reactions, comment_reactions, message_reactions
  all returned **401 permission denied**.
- IDOR review (authenticated): posts/comments/reactions inherit post
  visibility; messages/conversations/members are member-only with the
  joined-at history rule; notifications/reports/friendships are
  own-rows-only; profiles are member-visible by design (directory) but
  writable only by owner, with `is_admin`/presence columns protected;
  sender/author spoofing blocked by `with check (... = auth.uid())`
  everywhere; shared-post widening blocked by trigger.
- **Live IDOR test (anon):** fetching a profile/message by a swapped ID
  returned 401. Authenticated IDOR is prevented by the policies above
  (code-reviewed; not live-tested with a real account, per audit rules).
- SECURITY DEFINER functions all set `search_path = public` and check
  `auth.uid()`; trigger/helper functions have EXECUTE revoked from
  anon/authenticated.

### 9. Server-Side API & Secret Protection — PASS
- Only server code is `username-login`. Service-role key comes from
  Supabase-provided env vars, never from code/repo. CORS allowlist
  (Vercel + GitHub Pages + localhost), 4 KB body cap, username/password
  shape validation, generic errors, no email/password logging,
  `Cache-Control: no-store`. Dependency import pinned to
  `@supabase/supabase-js@2.121.0` (was floating `@2`) — redeploy the
  function for this to take effect.
- Timing: unknown username performs a doomed sign-in + delay so it
  resembles wrong-password timing.

### 10. Password Hashing & Authentication — PASS with trade-off
- Passwords are hashed by Supabase Auth (bcrypt) — the site never sees
  or stores password hashes. Reset flow uses email links; reset never
  reveals an email from a username.
- **Fix:** website now requires **10+ character** passwords at signup
  and reset (was 8). Owner should also set Supabase minimum to 10
  (manual step) so direct API signups match.
- **Trade-off (Iron's choice, 2026-12-27):** email confirmation is OFF
  so friends join instantly and avoid the free email rate limit. Risk:
  accounts with fake/typo emails, and username squatting is easier.
  Mitigations: admin dashboard + reports, captcha option, and turning
  signups off once everyone has joined. "Forgot password" still needs
  a real email and can hit the free email limit.

### 11. Secret scanning — PASS (no exposed secrets)
- Pattern scan of all source/docs for `sb_secret_`, service-role keys,
  JWTs, GitHub/AWS/Slack tokens, private keys, hardcoded passwords:
  **only warning comments** ("never paste the secret key") and the
  fail-safe detector in `app.js`. `js/config.js` contains only the
  project URL + **publishable anon key** (public by design, RLS-guarded).
  `.env.example`/`config.example.js` contain placeholders only.
  `.gitignore` excludes `.env*` (except example) and `node_modules`.
- The app refuses to start if a secret key is ever pasted into config,
  and tells the owner to rotate it.

### 12. Outdated / vulnerable npm packages — PASS
- The site has **no npm dependencies and no build step** (no
  `package.json`, no `node_modules` in repo). The only external library
  is `@supabase/supabase-js` from jsDelivr, pinned to exact version
  **2.121.0** with an SRI integrity hash + `crossorigin` — and 2.121.0
  is the current latest release (checked jsDelivr registry 2026-12-28).
  GitHub Actions in `pages.yml` use major-version tags
  (checkout@v4, configure-pages@v5, upload-pages-artifact@v3,
  deploy-pages@v4) with least-privilege permissions
  (`contents: read`, `pages: write`, `id-token: write`).
- Note: jsDelivr auto-minifies `supabase.min.js`; if a future library
  update changes the file, the SRI hash must be updated too or the
  library will refuse to load (fail-safe, not a vulnerability).

### 13. Admin API authorization test — PASS (live)
Anon → all four admin RPCs: **401 permission denied**. Non-admin members
are blocked by `is_admin()` inside each RPC (code-reviewed).

### 14. IDOR test — PASS
Anon ID-swap reads: **401**. Authenticated cross-user access is blocked
by RLS as detailed in §8. Storage list as anon returned `[]` and public
object URLs returned "Bucket not found" (buckets are private) for all
three buckets.

### 15. Production/development environment separation — N/A, documented
- Only **one environment exists: production** (one Supabase project, one
  Vercel deployment, GitHub Pages mirror of the same code/config). There
  are no dev keys to leak and no dev/prod mix-up possible today.
- If Iron adds a dev environment later: create a **separate Supabase
  project** for dev, keep its URL/anon key in a local-only
  `js/config.js` copy (never commit dev config over prod), run
  `schema.sql` there, and never point dev at the production database.
  The service-role key must never appear in either config.

---

## Fixes applied in this audit

**Frontend**
- `vercel.json` (new): CSP + frame-ancestors, X-Frame-Options,
  nosniff, Referrer-Policy, Permissions-Policy, HSTS, COOP.
  ⚠️ Deploy must include `vercel.json` in the Vercel file set, then
  verify headers with `curl -I https://mamar-tong.vercel.app/`.
- `index.html`: CSP `object-src/worker-src/manifest-src`, referrer
  meta, cache-bust `?v=20261228-security`.
- `js/app.js`: sanitized error messages, `logError()` + global error
  capture, magic-byte upload sniffing, MIME-derived extensions,
  sessionStorage privacy for inbox/notifications, 10-char passwords,
  CSP-safe avatar fallback.
- `supabase/functions/username-login/index.ts`: pinned supabase-js
  2.121.0 (redeploy function to apply).

**Database** — `supabase/migrations/20261228_security_hardening.sql`
(also folded into `schema.sql`; idempotent; either deploy order works):
admin audit log + `admin_list_audit_log()`, audit on report decisions
and admin-flag changes, post-reaction rate limit, immutable-field
guards, report consistency policy, conversation-creation brake,
storage upload guard (per-type sizes, extension↔MIME, upload rate).

## Residual risks (accepted / watch)
1. Email confirmation off → fake-email accounts possible (§10).
2. Session tokens in localStorage → XSS impact is high; CSP + escaping
   are the defense. Keep them strict.
3. Any member can message any member and add anyone to a group
   (Messenger-like); spam is handled by rate limits + reports + admin.
4. Signed media URLs are bearer links for 1 hour.
5. GitHub Pages mirror has no security headers (meta CSP only).
6. Free-tier limits: 1 GB storage, email rate limit for password reset,
   no point-in-time backups on free plan (see manual steps).
7. Username existence is checkable at signup (by design; usernames are
   public). Presence is reciprocal-opt-in.

## Manual steps for Iron (Supabase dashboard, ~5 minutes)
1. **Authentication → Providers → Email:** minimum password length
   **10**. (Keep "Confirm email" off only while friends are joining;
   consider turning signups off afterwards — Authentication →
   Providers → Email → "Allow new users to sign up".)
2. **Authentication → Rate Limits:** review defaults; lower
   sign-in/sign-up limits if abuse appears.
3. **Authentication → Bot and Abuse Protection:** enable captcha
   (Turnstile/hCaptcha) if spam accounts appear. (Needs a small
   website change to send the captcha token — ask Ren.)
4. **Edge Functions → username-login:** redeploy with the pinned
   import; confirm JWT verification stays OFF for this function only.
5. **Storage:** check usage monthly (1 GB free). Delete old large
   videos if it fills.
6. **Backups:** free plan has daily backups with limited retention and
   no PITR. For real safety, occasionally export: Database → Backups,
   or ask Ren to script a `pg_dump`-style export of the public tables.
7. **SQL Editor:** run `20261228_security_hardening.sql` once
   (main agent does this as part of deployment).
8. Never share the service-role/secret key or database password in
   chat, GitHub, or the website. If ever exposed: Supabase → Project
   Settings → API → rotate keys immediately.
