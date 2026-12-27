// Mamar Tong — log in with username (Supabase Edge Function)
//
// Why this exists: Supabase Auth signs people in with email + password, but
// Mamar Tong members also want to log in with their @username. Looking up a
// username's email in the browser would leak everyone's email address to
// anonymous callers, so that lookup happens here, on the server, instead.
// This function returns only a session on success — never an email address,
// and the same generic error whether the username does not exist or the
// password is wrong.
//
// Deploy (one time, in the Supabase dashboard):
//   Edge Functions -> Deploy a new function -> Via Editor
//   Name: username-login
//   Paste this whole file, then turn OFF JWT verification for this function
//   (it is a public login endpoint; nobody has a session yet when they call
//   it), and Deploy.
//
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided
// automatically by Supabase. Never paste those keys into this file or into
// the website.

import { createClient } from "jsr:@supabase/supabase-js@2.121.0";

const ALLOWED_ORIGINS = new Set([
  "https://ironmanironman68.github.io",
  "https://mamar-tong.vercel.app",
]);
const USERNAME_PATTERN = /^[a-z0-9_]{3,30}$/;
const MAX_BODY_BYTES = 4096;
const MAX_PASSWORD_LENGTH = 256;

// Very small in-memory brake on password guessing. Edge Function instances
// are short-lived, so this is only a speed bump — Supabase Auth's own rate
// limits are the real protection (see README).
const attempts = new Map<string, { count: number; resetAt: number }>();
const MAX_ATTEMPTS_PER_WINDOW = 20;
const WINDOW_MS = 5 * 60 * 1000;

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true; // Non-browser caller; CORS does not apply.
  if (ALLOWED_ORIGINS.has(origin)) return true;
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    );
  } catch {
    return false;
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
  if (origin && isAllowedOrigin(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(
  origin: string | null,
  status: number,
  body: Record<string, unknown>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

// One generic failure for "no such username" and "wrong password" alike, so
// this endpoint cannot be used to check which usernames exist.
function invalidCredentials(origin: string | null): Response {
  return jsonResponse(origin, 401, {
    error: "invalid_credentials",
    message: "Username or password is not correct.",
  });
}

function envValue(...names: string[]): string {
  for (const name of names) {
    const value = Deno.env.get(name);
    if (value) return value;
  }
  return "";
}

// Newer Supabase projects may expose keys as a JSON map of named keys
// (SUPABASE_PUBLISHABLE_KEYS / SUPABASE_SECRET_KEYS) instead of the classic
// single-key variables. Accept either shape.
function envKey(singleName: string, mapName: string): string {
  const single = Deno.env.get(singleName);
  if (single) return single;
  const map = Deno.env.get(mapName);
  if (!map) return "";
  try {
    const parsed = JSON.parse(map) as Record<string, unknown>;
    for (const value of Object.values(parsed)) {
      if (typeof value === "string" && value) return value;
    }
  } catch {
    // Fall through to empty; the caller reports a generic server error.
  }
  return "";
}

function tooManyAttempts(key: string): boolean {
  const now = Date.now();
  // Keep the map from growing without bound in a long-lived instance.
  if (attempts.size > 5000) {
    for (const [k, v] of attempts) {
      if (v.resetAt <= now) attempts.delete(k);
    }
  }
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > MAX_ATTEMPTS_PER_WINDOW;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");

  if (!isAllowedOrigin(origin)) {
    return jsonResponse(origin, 403, {
      error: "forbidden",
      message: "This login endpoint does not accept requests from that site.",
    });
  }
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") {
    return jsonResponse(origin, 405, {
      error: "method_not_allowed",
      message: "Use POST to log in.",
    });
  }

  const clientIp =
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  if (tooManyAttempts(clientIp)) {
    return jsonResponse(origin, 429, {
      error: "too_many_attempts",
      message: "Too many login tries. Wait a few minutes and try again.",
    });
  }

  // Read with a size cap so nobody can send this endpoint a huge payload.
  const raw = await req.text().catch(() => "");
  if (!raw || raw.length > MAX_BODY_BYTES) {
    return invalidCredentials(origin);
  }

  let username = "";
  let password = "";
  try {
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (typeof body.username === "string") {
      username = body.username.trim().replace(/^@/, "").toLowerCase();
    }
    if (typeof body.password === "string") password = body.password;
  } catch {
    return invalidCredentials(origin);
  }

  if (
    !USERNAME_PATTERN.test(username) ||
    !password ||
    password.length > MAX_PASSWORD_LENGTH
  ) {
    await sleep(300);
    return invalidCredentials(origin);
  }

  const supabaseUrl = envValue("SUPABASE_URL");
  const serviceRoleKey = envKey(
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_SECRET_KEYS",
  );
  const anonKey = envKey("SUPABASE_ANON_KEY", "SUPABASE_PUBLISHABLE_KEYS") ||
    envValue("SUPABASE_PUBLISHABLE_KEY");
  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    console.error("username-login: missing Supabase environment variables");
    return jsonResponse(origin, 500, {
      error: "server_error",
      message: "Username login is temporarily unavailable. Log in with your email instead.",
    });
  }

  const authOptions = {
    auth: { persistSession: false, autoRefreshToken: false },
  };
  const admin = createClient(supabaseUrl, serviceRoleKey, authOptions);
  const authClient = createClient(supabaseUrl, anonKey, authOptions);

  try {
    // Server-side only: username -> profile id -> that user's email.
    // The email never leaves this function.
    const { data: profile, error: profileError } = await admin
      .from("profiles")
      .select("id")
      .eq("username", username)
      .maybeSingle();
    if (profileError) throw profileError;

    let email = "";
    if (profile?.id) {
      const { data, error } = await admin.auth.admin.getUserById(profile.id);
      if (error) throw error;
      email = data.user?.email || "";
    }

    if (!email) {
      // Unknown username: still make a (doomed) sign-in attempt so the
      // response time looks like a wrong-password attempt, then fail with
      // the same generic error.
      await authClient.auth.signInWithPassword({
        email: "no-such-user@mamar-tong.invalid",
        password,
      }).catch(() => null);
      await sleep(300);
      return invalidCredentials(origin);
    }

    const { data, error } = await authClient.auth.signInWithPassword({
      email,
      password,
    });

    if (error || !data.session) {
      const message = error?.message || "";
      if (/email not confirmed/i.test(message)) {
        return jsonResponse(origin, 403, {
          error: "email_not_confirmed",
          message:
            "Please confirm your email first — check your inbox for the confirmation link.",
        });
      }
      await sleep(300);
      return invalidCredentials(origin);
    }

    // Session only. Deliberately no user object (it contains the email).
    return jsonResponse(origin, 200, {
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
      expires_at: data.session.expires_at,
      expires_in: data.session.expires_in,
      token_type: data.session.token_type,
    });
  } catch (err) {
    // Never log the password, the email, or the request body.
    console.error(
      "username-login failed:",
      err instanceof Error ? err.message : "unknown error",
    );
    return jsonResponse(origin, 500, {
      error: "server_error",
      message: "Username login is temporarily unavailable. Log in with your email instead.",
    });
  }
});
