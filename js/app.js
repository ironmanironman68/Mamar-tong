/* Mamar Tong — website app.
   Plain JavaScript + the Supabase client. All accounts, posts, friends and
   messages live in Supabase; Row Level Security (supabase/schema.sql)
   decides what each signed-in person can see. */

"use strict";

/* ---------------- Config & state ---------------- */

const CONFIG = window.MAMAR_TONG_CONFIG || {};

// Fail-safe: if the owner pastes the Supabase service_role / secret key by
// mistake, refuse to start. That key bypasses all security rules and must
// never be shipped to visitors.
function looksLikeSecretKey(key) {
  if (typeof key !== "string") return false;
  if (key.startsWith("sb_secret_")) return true;
  const parts = key.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(
      atob(parts[1].replaceAll("-", "+").replaceAll("_", "/")));
    return payload.role === "service_role";
  } catch {
    return false;
  }
}
const SECRET_KEY_PASTED = looksLikeSecretKey(CONFIG.SUPABASE_ANON_KEY);
const CONFIGURED =
  !SECRET_KEY_PASTED &&
  typeof CONFIG.SUPABASE_URL === "string" &&
  CONFIG.SUPABASE_URL.startsWith("https://") &&
  !CONFIG.SUPABASE_URL.includes("PASTE_") &&
  typeof CONFIG.SUPABASE_ANON_KEY === "string" &&
  CONFIG.SUPABASE_ANON_KEY.length > 20 &&
  !CONFIG.SUPABASE_ANON_KEY.includes("PASTE_");

let db = null;               // Supabase client
let currentUser = null;      // auth user
let currentProfile = null;   // row from public.profiles
let currentView = "home";
let currentParams = {};
let currentRoutePath = "#/home";
let pendingRoute = null;      // deep link remembered while logged out
let realtimeChannel = null;
let chatPollTimer = null;
let currentChatIsGroup = false;
let currentConversation = null;
let currentChatMembers = [];  // membership rows (read/delivered markers)
let currentChatProfiles = new Map();
let currentChatMessages = [];
let currentMessageReactions = new Map(); // message id -> reaction rows
let replyingTo = null;         // message being quoted in the composer
let messageReactionsAvailable = true;
let chatRenderSignature = "";
let deliveredRpcAvailable = true;
let currentConversations = []; // last loaded inbox list (for live search)
let inboxSearchTimer = null;
let inboxSearchSeq = 0;
let currentReactionRows = [];  // reactors modal cache
let currentReactionProfiles = new Map();
let currentReactionPostId = "";
let currentReactionKind = "post"; // "post" | "comment" (who-reacted modal)
let commentRepliesAvailable = true;   // feature-detected (pre-migration)
let commentReactionsAvailable = true; // feature-detected (pre-migration)
const expandedCommentThreads = new Set(); // parent comment ids
let highlightCommentId = ""; // from a notification deep link
const deliveredMarkedAt = new Map();
let renderToken = 0;          // increments per navigation; stale renders bail
let hasPaintedView = false;   // first paint gets no enter animation
const viewHtmlCache = new Map(); // route key -> last painted HTML (SWR)
let badgeRefreshInFlight = null;
let badgeRefreshQueued = false;
let lastBadgeRefreshAt = 0;
let passwordRecovery = false;
const profileCache = new Map();

// Public profile columns only. last_active_at / show_active are private:
// the database does not grant SELECT on them, and presence is only ever
// read through the get_presence() RPC (see Active status below).
const PROFILE_COLUMNS =
  "id, username, display_name, bio, hometown, avatar_color, cover_color, " +
  "avatar_path, cover_path, avatar_preset, is_admin, created_at";

const COLORS = [
  ["Tea Green", "#0e7a4f"],
  ["Cha Amber", "#f2a541"],
  ["Cha Brown", "#c96a1e"],
  ["Sky", "#3a86c8"],
  ["Rose", "#d94f70"],
  ["Purple", "#7b5ea7"],
  ["Teal", "#14919b"],
  ["Leaf", "#6aa84f"],
  ["Sunset", "#e4572e"],
  ["Navy", "#274156"],
  ["Black", "#111111"],
  ["White", "#ffffff"],
];

const REACTIONS = [
  ["like", "👍", "Like"],
  ["love", "❤️", "Love"],
  ["haha", "😆", "Haha"],
  ["wow", "😮", "Wow"],
  ["sad", "😢", "Sad"],
  ["angry", "😡", "Angry"],
];
const reactionMeta = (key) => REACTIONS.find(([k]) => k === key) || REACTIONS[0];

// Chat message reactions are content (like Messenger), so emoji are right
// here even though UI icons elsewhere are SVG.
const MESSAGE_REACTIONS = ["❤️", "😆", "😮", "😢", "😡", "👍"];

const CHAT_THEMES = [
  ["default", "Mamar Tong", "Tea green"],
  ["love", "Love", "Rose pink"],
  ["friends", "Friends", "Warm amber"],
  ["ocean", "Ocean", "Blue teal"],
  ["purple", "Purple", "Violet"],
  ["dark", "Dark", "Black"],
  ["sunset", "Sunset", "Orange glow"],
];
const CHAT_THEME_KEYS = CHAT_THEMES.map(([key]) => key);

function chatThemeKey(conversation) {
  const theme = conversation && conversation.theme;
  return CHAT_THEME_KEYS.includes(theme) ? theme : "default";
}

function isMissingChatUpgrade(error) {
  const msg = (error && error.message) || String(error || "");
  return /message_reactions|reply_to_id|nickname|theme|set_conversation_theme|rename_group_conversation|set_member_nickname|remove_group_member|schema cache|Could not find the (table|function|column)/i.test(msg);
}

function chatUpgradeToast(feature) {
  toast(`${feature} is not set up yet — the owner needs to run the chat upgrade in Supabase.`, true);
}


/* ---------------- Icons (inline SVG, stroke style) ----------------
   One consistent 24px grid, currentColor, so every button/nav item looks
   like part of the same set. No emoji as UI icons anywhere. */

const ICON_PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><path d="M15.5 5.2a3.5 3.5 0 0 1 0 6.6"/><path d="M17.5 15.3c2 .6 3.5 2.2 4 4.7"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.5-4.5"/>',
  inbox: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>',
  bell: '<path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>',
  heart: '<path d="M19 14c1.5-1.5 3-3.3 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3.4 1-4.5 2.5C10.9 4 9.3 3 7.5 3A5.5 5.5 0 0 0 2 8.5c0 2.2 1.5 4 3 5.5l7 7z"/>',
  comment: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  share: '<path d="M12 15V4"/><path d="m7 8 5-5 5 5"/><path d="M5 13v7h14v-7"/>',
  back: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  edit: '<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m6 6 1 15h10l1-15"/><path d="M10 11v6M14 11v6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0z"/><circle cx="12" cy="10" r="3"/>',
  userPlus: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20c.8-3.2 3.4-5 6.5-5 1.5 0 2.9.4 4 1.2"/><path d="M19 15v6M16 18h6"/>',
  thumb: '<path d="M7 22V11"/><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.3a2 2 0 0 0 2-1.7l1.2-9a2 2 0 0 0-2-2.3z"/><path d="M7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/>',
  message: '<path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.5L3 21l2-5.6A8.5 8.5 0 1 1 21 11.5z"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  checkDouble: '<path d="m2.5 13.5 4 4L15 9"/><path d="m11 17.5 1.5 1.5L21 10.5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  shield: '<path d="M12 22s8-3.6 8-10V5l-8-3-8 3v7c0 6.4 8 10 8 10z"/><path d="m9 11.5 2 2 4-4.5"/>',
  chart: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
  flag: '<path d="M5 21V4"/><path d="M5 4h13l-2.5 4L18 12H5"/>',
  reply: '<path d="m9 17-5-5 5-5"/><path d="M4 12h9a7 7 0 0 1 7 7v1"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  userMinus: '<circle cx="10" cy="8" r="3.5"/><path d="M3.5 20c.8-3.2 3.4-5 6.5-5 1.5 0 2.9.4 4 1.2"/><path d="M16 18h6"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.8"/><path d="m21 15-5-5L5 21"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  mic: '<rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21"/><path d="M8.5 21h7"/>',
  play: '<path d="m7 4.5 13 7.5-13 7.5z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  download: '<path d="M12 4v11"/><path d="m6.5 10.5 5.5 5.5 5.5-5.5"/><path d="M4 20h16"/>',
  gamepad: '<path d="M6 12h4M8 10v4"/><path d="M15 13h.01M18 11h.01"/><path d="M17.32 5H6.68a4 4 0 0 0-3.98 3.6L2 17a2 2 0 0 0 3.6 1.2L8 16h8l2.4 2.2A2 2 0 0 0 22 17l-.7-8.4A4 4 0 0 0 17.32 5z"/>',
  paperclip: '<path d="m20.5 11.5-8.2 8.2a5 5 0 0 1-7-7l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.6-7.6"/>',
};

function icon(name, className = "icon") {
  const paths = ICON_PATHS[name] || ICON_PATHS.home;
  return `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
    focusable="false">${paths}</svg>`;
}

const REACTION_ICONS = { like: "thumb", love: "heart", haha: "smile" };

const viewEl = document.getElementById("view");
const authEl = document.getElementById("auth-view");
const appEl = document.getElementById("app-view");

/* ---------------- Dark mode ----------------
   The inline script in index.html sets data-theme before first paint
   (saved choice wins; first visit follows the device setting).
   Toggling here persists the choice and syncs every switch. */
const THEME_STORAGE_KEY = "mamar-tong-theme";
function currentTheme() {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}
function applyTheme(theme, persist = true) {
  const next = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  document.querySelectorAll(".js-dark-toggle").forEach((el) => {
    el.setAttribute("aria-checked", String(next === "dark"));
  });
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", next === "dark" ? "#0f1411" : "#0a5c3c");
  if (persist) {
    try { localStorage.setItem(THEME_STORAGE_KEY, next); } catch (e) { /* private mode */ }
  }
}
function toggleTheme() {
  applyTheme(currentTheme() === "dark" ? "light" : "dark");
}
applyTheme(currentTheme(), false);

/* ---------------- Active status (online presence) ----------------
   Green dot + "Active now / Active Xm ago" in the inbox, chat header,
   friends, search and profiles. Privacy is reciprocal and enforced by
   the database (get_presence RPC): turn yours off in the menu and
   nobody sees you — and you stop seeing everybody else. Until the
   active-status migration is run, everything here quietly does
   nothing and the toggle explains it is not set up yet. */

const PRESENCE_ONLINE_MS = 2 * 60 * 1000;      // heartbeat < 2m = active now
const PRESENCE_HEARTBEAT_MS = 45 * 1000;       // heartbeat cadence
const PRESENCE_POLL_MS = 30 * 1000;            // presence refresh cadence
let presenceAvailable = true;   // false once the RPCs prove missing
let showActiveStatus = null;    // own toggle: true / false / null = unknown
let presenceCache = new Map();  // user id -> last-active epoch ms, or null
let presenceHeartbeatTimer = null;
let presencePollTimer = null;
let lastHeartbeatAt = 0;
let presenceRefreshQueued = false;

function isMissingPresence(error) {
  const msg = (error && error.message) || String(error || "");
  return /heartbeat|get_presence|set_active_status|get_active_status|last_active_at|show_active|schema cache|Could not find the (table|function|column)/i.test(msg);
}

function presenceLabel(lastActiveMs, now = Date.now()) {
  if (!lastActiveMs) return "";
  const diff = now - lastActiveMs;
  if (diff < PRESENCE_ONLINE_MS) return "Active now";
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return `Active ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Active ${hours}h ago`;
  if (hours < 48) return "Active yesterday";
  return "";
}

function isActiveNow(lastActiveMs, now = Date.now()) {
  return Boolean(lastActiveMs) && now - lastActiveMs < PRESENCE_ONLINE_MS;
}

/* Avatar with a green dot slot. The dot starts hidden and is switched
   on by updatePresenceDom() once presence data arrives. */
function avatarWithPresenceHtml(profile, size = "md") {
  if (!profile) return avatarHtml(profile, size);
  return `<span class="avatar-wrap avatar-wrap-${size}">${avatarHtml(profile, size)}<span
    class="presence-dot" data-presence-dot="${esc(profile.id)}" hidden
    role="img" aria-label="Active now" title="Active now"></span></span>`;
}

function groupAvatarWithPresenceHtml(memberIds) {
  const ids = (memberIds || []).filter((id) => id !== (currentUser && currentUser.id));
  return `<span class="avatar-wrap"><span class="group-avatar" aria-hidden="true">${icon("users")}</span><span
    class="presence-dot" data-presence-group-dot="${esc(ids.join(","))}" hidden
    role="img" aria-label="Someone is active now" title="Active now"></span></span>`;
}

function presenceTextHtml(userId, className = "presence-text", prefix = "") {
  return `<span class="${className}" data-presence-text="${esc(userId)}"
    data-presence-prefix="${esc(prefix)}"></span>`;
}

function syncActiveStatusToggle() {
  document.querySelectorAll(".js-active-toggle").forEach((el) => {
    el.setAttribute("aria-checked", String(showActiveStatus !== false));
  });
}

/* Paint cached presence into whatever is on screen, in place — no
   re-render, so scroll position and typing are never disturbed. */
function updatePresenceDom() {
  const now = Date.now();
  document.querySelectorAll("[data-presence-dot]").forEach((el) => {
    el.hidden = !isActiveNow(presenceCache.get(el.dataset.presenceDot), now);
  });
  document.querySelectorAll("[data-presence-group-dot]").forEach((el) => {
    const ids = (el.dataset.presenceGroupDot || "").split(",").filter(Boolean);
    el.hidden = !ids.some((id) => isActiveNow(presenceCache.get(id), now));
  });
  document.querySelectorAll("[data-presence-text]").forEach((el) => {
    const label = presenceLabel(presenceCache.get(el.dataset.presenceText), now);
    const fallback = el.dataset.presenceFallback || "";
    el.textContent = label
      ? `${el.dataset.presencePrefix || ""}${label}` : fallback;
    el.classList.toggle("is-active", label === "Active now");
  });
  document.querySelectorAll("[data-presence-group]").forEach((el) => {
    const ids = (el.dataset.presenceGroup || "").split(",").filter(Boolean);
    const active = ids.filter(
      (id) => isActiveNow(presenceCache.get(id), now)).length;
    const members = el.dataset.presenceMembers || "";
    el.textContent = active
      ? `${members ? `${members} · ` : ""}${active} active now`
      : (el.dataset.presenceFallback || "");
    el.classList.toggle("is-active", active > 0);
  });
}

function presenceIdsInDom() {
  const ids = new Set();
  document.querySelectorAll(
    "[data-presence-dot], [data-presence-text]").forEach((el) => {
    const id = el.dataset.presenceDot || el.dataset.presenceText;
    if (id) ids.add(id);
  });
  document.querySelectorAll(
    "[data-presence-group], [data-presence-group-dot]").forEach((el) => {
    (el.dataset.presenceGroup || el.dataset.presenceGroupDot || "")
      .split(",").filter(Boolean).forEach((id) => ids.add(id));
  });
  return [...ids];
}

async function refreshPresence(ids) {
  if (!db || !currentUser || !presenceAvailable) return;
  if (showActiveStatus === false) {
    // Reciprocal: mine is off, so I see nobody. Clear and repaint.
    presenceCache.clear();
    updatePresenceDom();
    return;
  }
  const wanted = [...new Set((ids || []).filter(Boolean))];
  if (!wanted.length) { updatePresenceDom(); return; }
  for (let i = 0; i < wanted.length; i += 200) {
    const chunk = wanted.slice(i, i + 200);
    const { data, error } = await db.rpc("get_presence", { user_ids: chunk });
    if (error) {
      if (isMissingPresence(error)) presenceAvailable = false;
      return;
    }
    const seen = new Set();
    (data || []).forEach((row) => {
      seen.add(row.user_id);
      presenceCache.set(row.user_id, new Date(row.last_active_at).getTime());
    });
    // No row = off, or inactive 48h+: show nothing for them.
    chunk.forEach((id) => { if (!seen.has(id)) presenceCache.set(id, null); });
  }
  updatePresenceDom();
}

/* After a render, fetch presence for whoever is now on screen. */
function queuePresenceRefresh() {
  if (presenceRefreshQueued) return;
  presenceRefreshQueued = true;
  setTimeout(() => {
    presenceRefreshQueued = false;
    updatePresenceDom();
    refreshPresence(presenceIdsInDom()).catch(() => {});
  }, 0);
}

async function sendHeartbeat(force = false) {
  if (!db || !currentUser || !presenceAvailable) return;
  if (!force && document.hidden) return;               // pause in background
  if (!force && Date.now() - lastHeartbeatAt < PRESENCE_HEARTBEAT_MS - 5000) return;
  lastHeartbeatAt = Date.now();
  const { data, error } = await db.rpc("heartbeat");
  if (error) {
    if (isMissingPresence(error)) presenceAvailable = false;
    return;
  }
  if (typeof data === "boolean" && data !== showActiveStatus) {
    showActiveStatus = data;
    syncActiveStatusToggle();
    if (!data) { presenceCache.clear(); updatePresenceDom(); }
  }
}

function startPresence() {
  stopPresenceTimers();
  if (!currentUser) return;
  sendHeartbeat(true).then(() => queuePresenceRefresh()).catch(() => {});
  presenceHeartbeatTimer = setInterval(() => {
    sendHeartbeat().catch(() => {});
  }, PRESENCE_HEARTBEAT_MS);
  presencePollTimer = setInterval(() => {
    if (document.hidden) return;
    refreshPresence(presenceIdsInDom()).catch(() => {});
  }, PRESENCE_POLL_MS);
}

function stopPresenceTimers() {
  clearInterval(presenceHeartbeatTimer);
  clearInterval(presencePollTimer);
  presenceHeartbeatTimer = null;
  presencePollTimer = null;
}

function stopPresence() {
  stopPresenceTimers();
  presenceCache.clear();
  showActiveStatus = null;
  lastHeartbeatAt = 0;
  syncActiveStatusToggle();
}

async function toggleActiveStatus() {
  if (!db || !currentUser) return;
  if (!presenceAvailable) {
    toast("Active status is not set up yet — the owner needs to run the active status update in Supabase.", true);
    return;
  }
  const next = showActiveStatus === false;   // unknown counts as on
  const previous = showActiveStatus;
  showActiveStatus = next;
  syncActiveStatusToggle();
  const { error } = await db.rpc("set_active_status", { enabled: next });
  if (error) {
    showActiveStatus = previous;
    syncActiveStatusToggle();
    if (isMissingPresence(error)) {
      presenceAvailable = false;
      toast("Active status is not set up yet — the owner needs to run the active status update in Supabase.", true);
    } else {
      toast(friendlyError(error), true);
    }
    return;
  }
  if (next) {
    lastHeartbeatAt = 0;
    await sendHeartbeat(true).catch(() => {});
    queuePresenceRefresh();
    toast("Active status on — friends can see when you are active.");
  } else {
    presenceCache.clear();
    updatePresenceDom();
    toast("Active status off — nobody sees you, and you won't see others.");
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && currentUser) {
    sendHeartbeat().catch(() => {});
    refreshPresence(presenceIdsInDom()).catch(() => {});
  }
});
window.addEventListener("pagehide", () => {
  // Best effort: stamp last-active as we leave (may not land on mobile).
  if (currentUser && Date.now() - lastHeartbeatAt > 10000) {
    sendHeartbeat(true).catch(() => {});
  }
});


/* ---------------- Small helpers ---------------- */

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function initials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (parts[0][0] + (parts[1] ? parts[1][0] : "")).toUpperCase();
}

function textColorFor(hex) {
  const h = String(hex || "#0e7a4f").replace("#", "");
  if (h.length !== 6) return "#ffffff";
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.72 ? "#1c2420" : "#ffffff";
}

/* ---------------- Preset character avatars ----------------
   Built-in boy + girl character profile pictures: illustrated avatar
   images in assets/avatars/ (boy-1..6.jpg, girl-1..6.jpg). Ids match
   the profiles.avatar_preset check constraint, so no migration is
   needed when artwork changes. Priority everywhere: uploaded photo >
   preset character > initials on avatar_color. If a preset image is
   missing (e.g. GitHub Pages, where binary assets are not pushed),
   the img removes itself and the initials underneath show through. */

const AVATAR_PRESETS = [
  { id: "boy-1", label: "Boy · green panjabi", group: "boy" },
  { id: "boy-2", label: "Boy · curly hair, glasses", group: "boy" },
  { id: "boy-3", label: "Boy · cap and hoodie", group: "boy" },
  { id: "boy-4", label: "Boy · beard, maroon shirt", group: "boy" },
  { id: "boy-5", label: "Boy · spiky hair, black tee", group: "boy" },
  { id: "boy-6", label: "Boy · white panjabi", group: "boy" },
  { id: "girl-1", label: "Girl · teal kurti", group: "girl" },
  { id: "girl-2", label: "Girl · rose saree", group: "girl" },
  { id: "girl-3", label: "Girl · purple hijab", group: "girl" },
  { id: "girl-4", label: "Girl · braid, amber dupatta", group: "girl" },
  { id: "girl-5", label: "Girl · bob, black outfit", group: "girl" },
  { id: "girl-6", label: "Girl · white kurti, glasses", group: "girl" },
];

// Preset avatar fallback without inline handlers (CSP blocks them):
// a missing preset image removes itself, initials underneath show.
document.addEventListener("error", (event) => {
  const el = event.target;
  if (el && el.dataset && el.dataset.removeOnError) el.remove();
}, true);

function avatarPresetById(id) {
  return AVATAR_PRESETS.find((preset) => preset.id === id) || null;
}

function avatarPresetImg(preset, className = "avatar-preset-img") {
  return `<img class="${className}" alt="" loading="lazy"
    src="assets/avatars/${preset.id}.jpg" data-remove-on-error="1">`;
}

function isMissingProfileMedia(error) {
  const msg = (error && error.message) || String(error || "");
  return /avatar_path|cover_path|avatar_preset|profile-media|bucket not found|schema cache|Could not find the (table|function|column)/i.test(msg);
}

function profileMediaToast() {
  toast("Profile pictures and cover photos are not set up yet — the owner needs to run the profile media update in Supabase.", true);
}

function avatarHtml(profile, size = "md") {
  if (!profile) return `<span class="avatar avatar-${size}" style="background:#999;color:#fff">?</span>`;
  const bg = profile.avatar_color || "#0e7a4f";
  const initialsSpan = esc(initials(profile.display_name));
  if (profile.avatar_path) {
    // Initials sit underneath; if the signed URL fails, they show through.
    return `<span class="avatar avatar-${size} avatar-photo"
      style="background:${esc(bg)};color:${textColorFor(bg)}" aria-hidden="true">${initialsSpan}<img
      class="avatar-photo-img" alt="" loading="lazy"
      data-media-bucket="profile-media" data-media-path="${esc(profile.avatar_path)}"></span>`;
  }
  const preset = avatarPresetById(profile.avatar_preset);
  if (preset) {
    // Initials underneath; if the preset image is unavailable they show.
    return `<span class="avatar avatar-${size} avatar-preset"
      style="background:${esc(bg)};color:${textColorFor(bg)}" aria-hidden="true"
      title="${esc(preset.label)}">${initialsSpan}${avatarPresetImg(preset)}</span>`;
  }
  return `<span class="avatar avatar-${size}" style="background:${esc(bg)};color:${textColorFor(bg)}"
    aria-hidden="true">${initialsSpan}</span>`;
}

function coverHtml(profile) {
  const photo = profile && profile.cover_path
    ? `<img class="cover-photo-img" alt="" loading="lazy"
        data-media-bucket="profile-media" data-media-path="${esc(profile.cover_path)}">`
    : "";
  return `<div class="profile-cover" style="background:${esc(profile.cover_color || "#f2a541")}">${photo}</div>`;
}

function timeAgo(iso) {
  const then = new Date(iso).getTime();
  const seconds = Math.max(1, Math.floor((Date.now() - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric", month: "short", year: "numeric",
  });
}

function messageClock(iso) {
  return new Date(iso).toLocaleTimeString(undefined, {
    hour: "numeric", minute: "2-digit",
  });
}

function sameLocalDay(a, b) {
  const x = new Date(a); const y = new Date(b);
  return x.getFullYear() === y.getFullYear() &&
    x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

function dateSeparatorLabel(iso) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (sameLocalDay(date, today)) return "Today";
  if (sameLocalDay(date, yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "short", day: "numeric", month: "short",
    year: date.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}

function conversationTime(iso) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (sameLocalDay(date, today)) return messageClock(iso);
  if (sameLocalDay(date, yesterday)) return "Yesterday";
  if (today - date < 7 * 24 * 60 * 60 * 1000) {
    return date.toLocaleDateString(undefined, { weekday: "short" });
  }
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function toast(message, isError = false) {
  const root = document.getElementById("toast-root");
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " error" : "");
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

function friendlyError(error) {
  const msg = (error && error.message) || String(error || "Something went wrong");
  if (/duplicate key|already exists|unique/i.test(msg)) {
    return "That username is already taken. Try another one.";
  }
  if (/invalid login credentials/i.test(msg)) {
    return "Email/username or password is not correct.";
  }
  if (/email not confirmed/i.test(msg)) {
    return "Please confirm your email first — check your inbox for the confirmation link.";
  }
  if (/friends-only post can only/i.test(msg)) {
    return "A friends-only post can only be shared with friends.";
  }
  if (/slow down/i.test(msg)) return msg;
  if (/password should be|password.*at least|weak password/i.test(msg)) {
    return "That password is too short or too weak. Use at least 10 characters.";
  }
  if (/rate limit|too many/i.test(msg)) {
    return "Too many tries. Wait a few minutes and try again.";
  }
  if (/failed to fetch|network|load failed/i.test(msg)) {
    return "Network problem. Check your connection and try again.";
  }
  // Never show raw database/API errors (they can leak schema details).
  // The full error goes to the console via logError for debugging.
  return "Something went wrong. Please try again.";
}

/* Client error logging: console only, with a stable prefix so the owner
   can find problems in devtools. Never logs passwords, tokens, or
   message content — only the error object the app already received. */
function logError(context, error) {
  try {
    console.error(`[mamar-tong] ${context}:`,
      (error && error.message) || String(error || "unknown error"));
  } catch (e) { /* logging must never break the app */ }
}
window.addEventListener("error", (event) => {
  logError("window error", event.error || event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  logError("unhandled rejection", event.reason);
});

function loadingHtml(text = "Loading…") {
  return `<div class="card loading" role="status">
    <span class="spinner" aria-hidden="true"></span>
    <span>${esc(text)}</span>
  </div>`;
}

/* Skeleton placeholders shaped like the real content, so the page
   height barely moves when data lands (no spinner-then-jump). */
function skeletonRowsHtml(count = 4) {
  return `<div class="skeleton-list" aria-hidden="true">${Array.from({ length: count }, () => `
    <div class="skeleton-row"><span class="skeleton skeleton-avatar"></span>
      <span class="skeleton-lines"><span class="skeleton skeleton-line wide"></span>
      <span class="skeleton skeleton-line narrow"></span></span></div>`).join("")}</div>`;
}
function feedSkeletonHtml() {
  return `<div role="status" aria-label="Loading your feed">${Array.from({ length: 3 }, () => `
    <section class="card skeleton-post" aria-hidden="true">
      <div class="skeleton-row"><span class="skeleton skeleton-avatar"></span>
        <span class="skeleton-lines"><span class="skeleton skeleton-line medium"></span>
        <span class="skeleton skeleton-line narrow"></span></span></div>
      <span class="skeleton skeleton-line wide"></span>
      <span class="skeleton skeleton-line wide"></span>
      <span class="skeleton skeleton-media"></span>
    </section>`).join("")}</div>`;
}
function inboxSkeletonHtml() {
  return `<div class="inbox-layout"><section class="card inbox-list inbox-panel" aria-label="Conversations">
    <div class="inbox-panel-head">
      <div class="inbox-search search-field">${icon("search", "icon icon-sm search-field-icon")}
        <input id="inbox-search" type="search" autocomplete="off" placeholder="Search chats or people…" enterkeyhint="search" disabled>
      </div>
      <div class="inbox-panel-actions">${inboxActionsHtml()}</div>
      <h2 class="inbox-section-title">Messages</h2>
    </div>
    <div role="status" aria-label="Loading your chats">${skeletonRowsHtml(6)}</div>
  </section>
  <section class="card inbox-placeholder" aria-hidden="true"><div class="empty-state">
    <img class="empty-logo" src="assets/logo.svg" alt="">
    <h2>Your adda, in your pocket</h2>
    <p>Pick a conversation, search for a friend above, or start a new private or group chat. Cha gorom, adda hok chorom.</p>
  </div></section></div>`;
}
function notificationsSkeletonHtml() {
  return `<section class="card" role="status" aria-label="Loading notifications">${skeletonRowsHtml(5)}</section>`;
}
function peopleSkeletonHtml() {
  return `<section class="card" role="status" aria-label="Loading people">${skeletonRowsHtml(5)}</section>`;
}

/* Stale-while-revalidate view cache: revisiting Home / Inbox /
   Notifications / Friends paints the last HTML instantly, then fresh
   data swaps in only if it actually changed. Also kept in
   sessionStorage (per user) so a reload paints before the network.
   Signed media URLs are stripped before caching so hydration always
   re-signs them; presence is repainted after every paint. */
const VIEW_CACHE_PREFIX = "mamar-tong-view-v4:"; // v2: home gained the game banner
function cleanHtmlForCache(html) {
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("[data-media-path]").forEach((el) => {
      el.removeAttribute("src");
      el.removeAttribute("data-media-loaded");
      el.classList.remove("media-unavailable");
    });
    doc.querySelectorAll(".presence-dot").forEach((el) => { el.hidden = true; });
    return doc.body.innerHTML;
  } catch (e) { return html; }
}
function rememberViewHtml(key, html) {
  if (!currentUser || !html) return;
  const clean = cleanHtmlForCache(html);
  viewHtmlCache.set(key, clean);
  // Offline reading: persist per user in localStorage (feed, inbox,
  // chats, profile) so the app opens offline with saved content.
  // Keyed by user id and wiped on logout (clearViewCache).
  try {
    localStorage.setItem(`${VIEW_CACHE_PREFIX}${currentUser.id}:${key}`, clean);
  } catch (e) { /* quota / private mode: memory cache still works */ }
}
function cachedViewHtml(key) {
  if (viewHtmlCache.has(key)) return viewHtmlCache.get(key);
  if (!currentUser) return "";
  try {
    const html = localStorage.getItem(`${VIEW_CACHE_PREFIX}${currentUser.id}:${key}`) || "";
    if (html) viewHtmlCache.set(key, html);
    return html;
  } catch (e) { return ""; }
}
function invalidateViewCache(key) {
  viewHtmlCache.delete(key);
  if (!currentUser) return;
  try { localStorage.removeItem(`${VIEW_CACHE_PREFIX}${currentUser.id}:${key}`); }
  catch (e) { /* ignore */ }
}
function clearViewCache() {
  viewHtmlCache.clear();
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith(VIEW_CACHE_PREFIX))
      .forEach((k) => localStorage.removeItem(k));
  } catch (e) { /* ignore */ }
}
/* Swap view HTML only when it changed — identical re-renders (realtime,
   polling, presence) must not touch the DOM at all. */
function paintViewHtml(html) {
  if (viewEl.innerHTML === html) return false;
  viewEl.innerHTML = html;
  return true;
}

/* Offline (js/offline.js): cached reading + queued sending. */
const offlineApi = () => window.MTOffline || null;
const isOfflineNow = () => !navigator.onLine;
const isNetworkError = (error) => {
  const api = offlineApi();
  return api ? api.isNetworkError(error) : isOfflineNow();
};
function offlineNoticeHtml() {
  return `<div class="offline-notice" role="status"><span aria-hidden="true">📴</span>
    <span><strong>অফলাইন — you are offline.</strong> Showing saved chats and feed.
    New messages/posts will queue as ⏳ Pending and send automatically when
    internet returns; friends cannot receive them while you are offline.</span></div>`;
}
function viewCacheKeyFor(viewName, params = {}) {
  if (viewName === "chat") return `chat:${params.id || ""}`;
  if (viewName === "profile") return `profile:${params.username || params.id || "me"}`;
  return viewName;
}

function emptyHtml(iconName, text, title = "") {
  return `<div class="card empty-state">
    <span class="empty-icon" aria-hidden="true">${icon(iconName, "icon icon-lg")}</span>
    ${title ? `<h2>${esc(title)}</h2>` : ""}
    <p>${esc(text)}</p>
  </div>`;
}

function pageHeadHtml(title, subtitle = "", actionsHtml = "") {
  return `<div class="page-head">
    <div class="page-head-text"><h1>${esc(title)}</h1>
    ${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div>
    ${actionsHtml ? `<div class="page-head-actions">${actionsHtml}</div>` : ""}
  </div>`;
}

/* Auto-growing text boxes: start at a fixed compact height, grow with the
   text up to a max height, then scroll inside the box. */
function autoGrow(el) {
  if (!el || el.tagName !== "TEXTAREA") return;
  const max = Number(el.dataset.maxHeight || 180);
  el.style.height = "auto";
  const next = Math.min(el.scrollHeight, max);
  el.style.height = `${next}px`;
  el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
}
function initAutoGrow(root = document) {
  root.querySelectorAll("textarea.auto-grow").forEach((el) => autoGrow(el));
}
function resetTextBox(el) {
  if (!el) return;
  el.value = "";
  autoGrow(el);
}

function openModal(html) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `<div class="modal-backdrop" data-close-modal>
      <div class="modal" role="dialog" aria-modal="true">${html}</div>
    </div>`;
  initAutoGrow(root);
  queuePresenceRefresh();
  const first = root.querySelector("input, textarea, select, button");
  if (first) first.focus();
}

function closeModal() {
  document.getElementById("modal-root").innerHTML = "";
}

function confirmModal(title, body, confirmLabel = "Yes") {
  return new Promise((resolve) => {
    openModal(`
      <h2>${esc(title)}</h2>
      <p>${esc(body)}</p>
      <div class="modal-actions">
        <button type="button" class="btn" data-confirm="no">Cancel</button>
        <button type="button" class="btn btn-danger" data-confirm="yes">${esc(confirmLabel)}</button>
      </div>`);
    document.getElementById("modal-root").querySelectorAll("[data-confirm]")
      .forEach((btn) => btn.addEventListener("click", () => {
        closeModal();
        resolve(btn.dataset.confirm === "yes");
      }));
  });
}

/* ---------------- Media (photos, videos, voice messages) ----------------
   Files live in two PRIVATE Supabase Storage buckets and are shown only
   through short-lived signed URLs:
     post-media: <author_id>/<random>.<ext>
     chat-media: <conversation_id>/<sender_id>/<random>.<ext>
   Storage RLS (supabase/migrations/20261227_media.sql) decides who may
   read each file; the database triggers stop a post/message pointing at
   someone else's upload. One photo/video per post and one photo, video,
   or voice clip per message (v1). Supabase free storage is 1 GB total,
   so images are shrunk before upload and sizes are capped. */

const MEDIA_LIMITS = {
  image: 10 * 1024 * 1024,   // 10 MB
  video: 50 * 1024 * 1024,   // 50 MB
  audio: 10 * 1024 * 1024,   // 10 MB (voice notes are far smaller)
};
const MEDIA_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MEDIA_VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];
const MEDIA_AUDIO_TYPES = [
  "audio/webm", "audio/ogg", "audio/mp4", "audio/x-m4a",
  "audio/mpeg", "audio/wav", "audio/x-wav",
];
const VOICE_MAX_SECONDS = 120;

let composerMedia = null;      // { file, type, url } picked in post composer
let chatMedia = null;          // { file, type, url, duration } picked in chat
let voiceRecorder = null;      // active MediaRecorder session, if any
const pendingMediaSends = new Map(); // temp message id -> send payload (retry)
const signedUrlCache = new Map();    // "bucket/path" -> { url, expiresAt }

function isMissingMedia(error) {
  const msg = (error && error.message) || String(error || "");
  return /media_path|media_type|media_duration|post-media|chat-media|bucket not found|schema cache|Could not find the (table|function|column)/i.test(msg);
}

function mediaToast() {
  toast("Photos, videos and voice messages are not set up yet — the owner needs to run the media update in Supabase.", true);
}

function mediaTypeOfFile(file) {
  const type = (file && file.type || "").split(";")[0].trim().toLowerCase();
  if (MEDIA_IMAGE_TYPES.includes(type)) return "image";
  if (MEDIA_VIDEO_TYPES.includes(type)) return "video";
  if (MEDIA_AUDIO_TYPES.includes(type)) return "audio";
  return null;
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function mediaLabelForType(type) {
  return type === "image" ? "Photo"
    : type === "video" ? "Video"
    : type === "audio" ? "Voice message" : "";
}

// Inbox preview / reply quote / search text for a message: the caption if
// there is one, otherwise a plain label ("Photo", "Video", "Voice message").
function messagePreviewText(message) {
  if (!message) return "";
  const label = mediaLabelForType(message.media_type);
  const text = String(message.content || "").trim();
  if (label && text) return `${label}: ${text}`;
  return label || text;
}

function validateMediaFile(file, allowAudio = false) {
  const type = mediaTypeOfFile(file);
  if (!type || (type === "audio" && !allowAudio)) {
    throw new Error(allowAudio
      ? "That file type is not supported. Send a photo, video, or audio file."
      : "That file type is not supported. Post a photo (JPG, PNG, WebP, GIF) or a video (MP4, WebM, MOV).");
  }
  if (file.size > MEDIA_LIMITS[type]) {
    const cap = type === "video" ? "50 MB" : "10 MB";
    throw new Error(type === "video"
      ? `That video is ${formatBytes(file.size)} — videos can be up to ${cap}. Try a shorter clip.`
      : `That ${type === "audio" ? "audio file" : "photo"} is ${formatBytes(file.size)} — the limit is ${cap}.`);
  }
  return type;
}

/* Shrink big photos before upload (max 1920px) to save the 1 GB free
   storage. JPEG/WebP become JPEG; PNG stays PNG so transparency survives;
   GIFs are left alone so animation survives. Any failure keeps the
   original file. */
async function compressImageFile(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) return file;
  try {
    let bitmap = null;
    let width = 0;
    let height = 0;
    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(file);
      width = bitmap.width; height = bitmap.height;
    } else {
      const url = URL.createObjectURL(file);
      try {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve; img.onerror = reject; img.src = url;
        });
        bitmap = img; width = img.naturalWidth; height = img.naturalHeight;
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    const maxDim = 1920;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    if (scale === 1 && file.size < 1500 * 1024) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (bitmap.close) bitmap.close();
    const outType = file.type === "image/png" ? "image/png" : "image/jpeg";
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, outType, 0.85));
    if (!blob || (scale === 1 && blob.size >= file.size)) return file;
    const ext = outType === "image/png" ? "png" : "jpg";
    const name = file.name.replace(/\.[^.]+$/, "") + "." + ext;
    return new File([blob], name, { type: outType });
  } catch (e) {
    return file;
  }
}

async function prepareMediaFile(file, allowAudio = false) {
  let type = validateMediaFile(file, allowAudio);
  await assertMediaSignature(file);
  let prepared = file;
  if (type === "image") {
    prepared = await compressImageFile(file);
    type = validateMediaFile(prepared, allowAudio);
  }
  return { file: prepared, type };
}

function mediaExtension(file) {
  // Extension comes from the validated MIME type only — never from the
  // user's filename, so "photo.html" cannot become a stored .html file.
  const map = {
    "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
    "image/gif": "gif", "video/mp4": "mp4", "video/webm": "webm",
    "video/quicktime": "mov", "audio/webm": "webm", "audio/ogg": "ogg",
    "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/mpeg": "mp3",
    "audio/wav": "wav", "audio/x-wav": "wav",
  };
  return map[(file.type || "").split(";")[0].trim().toLowerCase()] || "bin";
}

/* Magic-byte sniffing: the declared MIME type is attacker-controlled,
   so verify the file actually starts like the type it claims. This
   stops renamed HTML/SVG/script files entering media buckets. */
async function sniffMediaType(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const ascii = (start, len) =>
      String.fromCharCode(...head.slice(start, start + len));
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
    if (head[0] === 0x89 && ascii(1, 3) === "PNG") return "image/png";
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "audio/wav";
    if (ascii(0, 3) === "GIF") return "image/gif";
    if (ascii(4, 4) === "ftyp") {
      const brand = ascii(8, 4);
      if (brand.startsWith("qt")) return "video/quicktime";
      if (/M4A|mp4a/i.test(brand)) return "audio/mp4";
      return "video/mp4";
    }
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      return (file.type || "").startsWith("audio/") ? "audio/webm" : "video/webm";
    }
    if (ascii(0, 4) === "OggS") return "audio/ogg";
    if (ascii(0, 3) === "ID3" || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)) {
      return "audio/mpeg";
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function assertMediaSignature(file) {
  const declared = (file.type || "").split(";")[0].trim().toLowerCase();
  const sniffed = await sniffMediaType(file);
  const equivalent = {
    "audio/x-m4a": "audio/mp4", "audio/x-wav": "audio/wav",
  };
  if (!sniffed || (sniffed !== declared && equivalent[declared] !== sniffed)) {
    throw new Error(
      "That file does not look like a real photo, video, or audio file.");
  }
}

function randomMediaFileName(file) {
  const id = (crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  return `${id}.${mediaExtension(file)}`;
}

async function uploadMediaFile(bucket, path, file) {
  const { error } = await db.storage.from(bucket).upload(path, file, {
    contentType: (file.type || "application/octet-stream").split(";")[0],
    upsert: false,
  });
  if (error) throw error;
  return path;
}

async function removeMediaObject(bucket, path) {
  if (!bucket || !path) return;
  try {
    await db.storage.from(bucket).remove([path]);
  } catch (e) { /* best-effort cleanup only */ }
  signedUrlCache.delete(`${bucket}/${path}`);
}

async function signedMediaUrl(bucket, path, download = false) {
  const key = `${bucket}/${path}`;
  const cached = signedUrlCache.get(key);
  if (!download && cached && cached.expiresAt > Date.now() + 60000) {
    return cached.url;
  }
  const options = download ? { download: true } : undefined;
  const { data, error } = await db.storage.from(bucket)
    .createSignedUrl(path, 3600, options);
  if (error) throw error;
  if (!download) {
    signedUrlCache.set(key, {
      url: data.signedUrl, expiresAt: Date.now() + 55 * 60 * 1000,
    });
  }
  return data.signedUrl;
}

/* Fill in signed URLs for rendered media elements. Elements carry
   data-media-bucket / data-media-path and no src until this runs, so a
   private file is never linked publicly. Batched per bucket and cached. */
let mediaHydrateQueued = false;
function hydrateMedia(root = document) {
  if (!db || !root || !root.querySelectorAll) return;
  const els = [...root.querySelectorAll(
    "[data-media-path]:not([data-media-loaded])")];
  if (!els.length) return;
  const byBucket = new Map();
  els.forEach((el) => {
    const bucket = el.dataset.mediaBucket;
    if (!byBucket.has(bucket)) byBucket.set(bucket, []);
    byBucket.get(bucket).push(el);
  });
  byBucket.forEach(async (bucketEls, bucket) => {
    const paths = [...new Set(bucketEls.map((el) => el.dataset.mediaPath))];
    const fresh = paths.filter((path) => {
      const cached = signedUrlCache.get(`${bucket}/${path}`);
      return !cached || cached.expiresAt <= Date.now() + 60000;
    });
    if (fresh.length) {
      try {
        const { data, error } = await db.storage.from(bucket)
          .createSignedUrls(fresh, 3600);
        if (error) throw error;
        (data || []).forEach((row) => {
          if (row.signedUrl) {
            signedUrlCache.set(`${bucket}/${row.path}`, {
              url: row.signedUrl, expiresAt: Date.now() + 55 * 60 * 1000,
            });
          }
        });
      } catch (e) { /* placeholders stay; text around them still works */ }
    }
    bucketEls.forEach((el) => {
      const cached = signedUrlCache.get(`${bucket}/${el.dataset.mediaPath}`);
      if (cached) {
        el.src = cached.url;
        el.dataset.mediaLoaded = "1";
        el.classList.remove("media-unavailable");
      } else {
        el.classList.add("media-unavailable");
        el.dataset.mediaLoaded = "error";
      }
    });
  });
}

function queueHydrateMedia() {
  if (mediaHydrateQueued) return;
  mediaHydrateQueued = true;
  setTimeout(() => {
    mediaHydrateQueued = false;
    hydrateMedia(document);
  }, 30);
}

if (typeof MutationObserver === "function" && document.body) {
  new MutationObserver(queueHydrateMedia)
    .observe(document.body, { childList: true, subtree: true });
}

/* Rendered media blocks. Local (optimistic) media carries a blob URL in
   local_media_url and renders immediately; saved media waits for its
   signed URL via hydrateMedia. */
function postMediaHtml(post) {
  if (!post || !post.media_path || !post.media_type) return "";
  const attrs = `data-media-bucket="post-media" data-media-path="${esc(post.media_path)}"`;
  if (post.media_type === "video") {
    return `<div class="post-media">
      <video class="post-media-video" controls playsinline preload="metadata" ${attrs}
        aria-label="Video post"></video>
    </div>`;
  }
  return `<div class="post-media">
    <button type="button" class="post-media-photo" data-action="open-lightbox"
        data-bucket="post-media" data-path="${esc(post.media_path)}" data-type="image"
        aria-label="View photo full screen">
      <img alt="Photo post" loading="lazy" ${attrs}>
    </button>
  </div>`;
}

function voicePlayerHtml(message) {
  const local = message.local_media_url || "";
  const srcAttrs = local
    ? `src="${esc(local)}"`
    : `data-media-bucket="chat-media" data-media-path="${esc(message.media_path || "")}"`;
  const duration = message.media_duration_seconds;
  return `<span class="voice-player" data-voice-player>
    <button type="button" class="voice-play-btn" data-action="voice-play"
        aria-label="Play voice message">${icon("play", "icon icon-sm")}</button>
    <span class="voice-track" aria-hidden="true">
      <span class="voice-progress-fill"></span>
    </span>
    <span class="voice-time">${esc(duration ? formatDuration(duration) : "0:00")}</span>
    <button type="button" class="voice-speed-btn" data-action="voice-speed"
        aria-label="Playback speed">1×</button>
    <audio class="voice-audio" preload="metadata" playsinline ${srcAttrs}></audio>
  </span>`;
}

function messageMediaHtml(message) {
  if (!message || !message.media_type) return "";
  if (!message.media_path && !message.local_media_url) return "";
  const local = message.local_media_url || "";
  const attrs = local
    ? `src="${esc(local)}"`
    : `data-media-bucket="chat-media" data-media-path="${esc(message.media_path)}"`;
  const progress = message.pending
    ? `<span class="media-upload-progress" aria-hidden="true"><span></span></span>`
    : "";
  if (message.media_type === "audio") {
    return `${voicePlayerHtml(message)}${progress}`;
  }
  if (message.media_type === "video") {
    return `<span class="message-media">
      <video class="message-media-video" controls playsinline preload="metadata" ${attrs}
        aria-label="Video message"></video>${progress}
    </span>`;
  }
  const lightboxAttrs = message.media_path
    ? `data-action="open-lightbox" data-bucket="chat-media"
       data-path="${esc(message.media_path)}" data-type="image"`
    : "";
  return `<span class="message-media">
    <button type="button" class="message-media-photo" ${lightboxAttrs}
        aria-label="View photo full screen">
      <img alt="Photo message" loading="lazy" ${attrs}>
    </button>${progress}
  </span>`;
}

async function openMediaLightbox(bucket, path, type) {
  openModal(`<div class="media-lightbox">${loadingHtml("Loading…")}</div>`);
  try {
    const [url, downloadUrl] = await Promise.all([
      signedMediaUrl(bucket, path),
      signedMediaUrl(bucket, path, true).catch(() => ""),
    ]);
    const body = type === "video"
      ? `<video class="media-lightbox-video" controls playsinline autoplay src="${esc(url)}"></video>`
      : `<img class="media-lightbox-img" alt="Photo" src="${esc(url)}">`;
    openModal(`<div class="media-lightbox">
      ${body}
      <div class="modal-actions">
        ${downloadUrl ? `<a class="btn" href="${esc(downloadUrl)}" download
          target="_blank" rel="noopener">${icon("download", "icon icon-sm")} Download</a>` : ""}
        <button type="button" class="btn btn-primary" data-close-modal-button>Close</button>
      </div>
    </div>`);
  } catch (error) {
    closeModal();
    if (isMissingMedia(error)) mediaToast();
    else toast("That media could not be loaded. It may have been deleted.", true);
  }
}

/* Voice player controls (event delegation; audio events do not bubble,
   so these listen in the capture phase). */
function voicePlayerParts(audio) {
  const player = audio.closest("[data-voice-player]");
  if (!player) return null;
  return {
    player,
    playBtn: player.querySelector(".voice-play-btn"),
    fill: player.querySelector(".voice-progress-fill"),
    time: player.querySelector(".voice-time"),
  };
}

function syncVoicePlayer(audio) {
  const parts = voicePlayerParts(audio);
  if (!parts) return;
  const playing = !audio.paused && !audio.ended;
  if (parts.playBtn) {
    parts.playBtn.innerHTML = icon(playing ? "pause" : "play", "icon icon-sm");
    parts.playBtn.setAttribute("aria-label",
      playing ? "Pause voice message" : "Play voice message");
  }
  const duration = Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration : 0;
  if (parts.fill) {
    parts.fill.style.width = duration
      ? `${Math.min(100, (audio.currentTime / duration) * 100)}%` : "0%";
  }
  if (parts.time) {
    parts.time.textContent = playing || audio.currentTime > 0
      ? formatDuration(audio.currentTime)
      : formatDuration(duration);
  }
}

["play", "pause", "timeupdate", "loadedmetadata", "ended"].forEach((name) => {
  document.addEventListener(name, (event) => {
    const el = event.target;
    if (!el || !el.classList || !el.classList.contains("voice-audio")) return;
    if (name === "play") {
      document.querySelectorAll(".voice-audio").forEach((other) => {
        if (other !== el && !other.paused) other.pause();
      });
    }
    if (name === "ended") el.currentTime = 0;
    syncVoicePlayer(el);
  }, true);
});

/* ---------------- Voice recording ---------------- */

function voiceMimeType() {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = [
    "audio/webm;codecs=opus", "audio/webm", "audio/mp4",
    "audio/ogg;codecs=opus", "audio/ogg",
  ];
  return candidates.find((type) =>
    MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(type)) || "";
}

function renderVoiceRecordBar() {
  const bar = document.getElementById("voice-record-bar");
  if (!bar) return;
  if (!voiceRecorder) {
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  bar.hidden = false;
  bar.innerHTML = `
    <span class="voice-record-dot" aria-hidden="true"></span>
    <span class="voice-record-time" id="voice-record-time">0:00</span>
    <span class="voice-record-bars" aria-hidden="true">
      <span></span><span></span><span></span><span></span><span></span>
      <span></span><span></span><span></span><span></span><span></span>
    </span>
    <button type="button" class="chat-icon-btn voice-record-cancel"
        data-action="voice-record-cancel" aria-label="Cancel recording"
        title="Cancel">${icon("trash", "icon icon-sm")}</button>
    <button type="button" class="btn btn-small btn-primary voice-record-send"
        data-action="voice-record-send">${icon("send", "icon icon-sm")} Send</button>`;
}

async function startVoiceRecording() {
  if (voiceRecorder) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia ||
      typeof MediaRecorder === "undefined") {
    toast("Voice messages are not supported in this browser.", true);
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    toast(error && error.name === "NotAllowedError"
      ? "Microphone permission was denied. Allow microphone access in your browser to send voice messages."
      : "Could not start the microphone. Check that another app is not using it.", true);
    return;
  }
  const mimeType = voiceMimeType();
  const recorder = new MediaRecorder(stream,
    mimeType ? { mimeType } : undefined);
  const session = {
    recorder,
    stream,
    chunks: [],
    startedAt: Date.now(),
    discard: false,
    sendOnStop: false,
    timer: null,
    autoStop: null,
  };
  voiceRecorder = session;
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data && event.data.size) session.chunks.push(event.data);
  });
  recorder.addEventListener("stop", () => {
    const duration = Math.min(VOICE_MAX_SECONDS,
      Math.max(0.1, (Date.now() - session.startedAt) / 1000));
    const baseType = (recorder.mimeType || mimeType || "audio/webm")
      .split(";")[0];
    const blob = new Blob(session.chunks, { type: baseType });
    cleanupVoiceRecorder(session);
    if (session.discard || !blob.size) {
      if (!session.discard) toast("That recording was empty. Try again.", true);
      return;
    }
    const ext = mediaExtension({ name: "", type: baseType });
    const file = new File([blob], `voice-message.${ext}`, { type: baseType });
    if (session.sendOnStop) {
      const form = document.getElementById("chat-form");
      const replyTo = replyingTo && form &&
        replyingTo.conversation_id === form.dataset.conversation
        ? replyingTo : null;
      setReplyTo(null);
      sendChatMessage({
        conversationId: form ? form.dataset.conversation : currentParams.id,
        content: "", file, mediaType: "audio", duration, replyTo,
      }).catch((error) => toast(friendlyError(error), true));
    } else {
      // Auto-stopped at the 2-minute cap: leave it in the composer
      // preview so Iron chooses when to send.
      setChatMedia({ file, type: "audio", duration });
      toast("Recording stopped at 2 minutes — tap send when ready.");
    }
  });
  recorder.start(250);
  renderVoiceRecordBar();
  session.timer = setInterval(() => {
    const el = document.getElementById("voice-record-time");
    if (el) {
      el.textContent = formatDuration((Date.now() - session.startedAt) / 1000);
    }
  }, 250);
  session.autoStop = setTimeout(() => {
    if (voiceRecorder === session && recorder.state !== "inactive") {
      recorder.stop();
    }
  }, VOICE_MAX_SECONDS * 1000);
}

function cleanupVoiceRecorder(session) {
  clearInterval(session.timer);
  clearTimeout(session.autoStop);
  session.stream.getTracks().forEach((track) => track.stop());
  if (voiceRecorder === session) voiceRecorder = null;
  renderVoiceRecordBar();
}

function stopVoiceRecording({ discard = false, send = false } = {}) {
  const session = voiceRecorder;
  if (!session) return;
  session.discard = discard;
  session.sendOnStop = send;
  if (session.recorder.state !== "inactive") session.recorder.stop();
  else cleanupVoiceRecorder(session);
}

function audioFileDuration(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const audio = new Audio();
    audio.preload = "metadata";
    audio.onloadedmetadata = () => {
      const duration = Number.isFinite(audio.duration) ? audio.duration : null;
      URL.revokeObjectURL(url);
      resolve(duration);
    };
    audio.onerror = () => { URL.revokeObjectURL(url); reject(new Error("audio")); };
    audio.src = url;
  });
}

/* ---------------- Composer media previews ---------------- */

function mediaPreviewHtml(media, removeAction) {
  if (!media) return "";
  const { file, type, url, duration } = media;
  const thumb = type === "image"
    ? `<img class="media-preview-thumb" alt="" src="${esc(url)}">`
    : type === "video"
      ? `<video class="media-preview-thumb" muted playsinline preload="metadata" src="${esc(url)}"></video>`
      : `<span class="media-preview-audio">${icon("mic")}</span>`;
  const label = type === "audio"
    ? `Voice message${duration ? ` · ${formatDuration(duration)}` : ""}`
    : `${mediaLabelForType(type)} · ${formatBytes(file.size)}`;
  return `<div class="media-preview">
    ${thumb}
    <span class="media-preview-info">
      <span class="media-preview-name truncate" title="${esc(file.name)}">${esc(file.name)}</span>
      <span class="media-preview-meta">${esc(label)}</span>
      <span class="media-upload-progress" hidden aria-hidden="true"><span></span></span>
    </span>
    <button type="button" class="chat-icon-btn media-preview-remove"
        data-action="${removeAction}" aria-label="Remove attachment"
        title="Remove">${icon("x", "icon icon-sm")}</button>
  </div>`;
}

function setComposerMedia(media) {
  if (composerMedia && composerMedia.url) {
    URL.revokeObjectURL(composerMedia.url);
  }
  composerMedia = media
    ? { ...media, url: URL.createObjectURL(media.file) } : null;
  const box = document.getElementById("composer-media-preview");
  if (box) {
    box.innerHTML = mediaPreviewHtml(composerMedia, "composer-media-remove");
    box.hidden = !composerMedia;
  }
}

function setChatMedia(media) {
  if (chatMedia && chatMedia.url) URL.revokeObjectURL(chatMedia.url);
  chatMedia = media
    ? { ...media, url: URL.createObjectURL(media.file) } : null;
  const box = document.getElementById("chat-media-preview");
  if (box) {
    box.innerHTML = mediaPreviewHtml(chatMedia, "chat-media-remove");
    box.hidden = !chatMedia;
  }
  updateChatSendState();
}

function updateChatSendState() {
  const input = document.getElementById("chat-input");
  const send = document.getElementById("chat-send");
  const form = document.getElementById("chat-form");
  const hasText = Boolean(input && input.value.trim().length > 0);
  const ready = hasText || Boolean(chatMedia);
  if (send) send.disabled = !ready;
  if (form) form.classList.toggle("has-text", ready);
}

/* ---------------- Data helpers ---------------- */

async function fetchProfiles(ids) {
  const wanted = [...new Set((ids || []).filter(Boolean))];
  const missing = wanted.filter((id) => !profileCache.has(id));
  if (missing.length) {
    const { data, error } = await db.from("profiles").select(PROFILE_COLUMNS).in("id", missing);
    if (error) throw error;
    (data || []).forEach((p) => profileCache.set(p.id, p));
  }
  const map = new Map();
  wanted.forEach((id) => { if (profileCache.has(id)) map.set(id, profileCache.get(id)); });
  return map;
}

async function fetchProfile(id) {
  const map = await fetchProfiles([id]);
  return map.get(id) || null;
}

async function loadFriendships() {
  const { data, error } = await db
    .from("friendships")
    .select("*")
    .or(`requester_id.eq.${currentUser.id},addressee_id.eq.${currentUser.id}`);
  if (error) throw error;
  const friends = new Set();
  const incoming = new Set();
  const outgoing = new Set();
  (data || []).forEach((row) => {
    const other = row.requester_id === currentUser.id ? row.addressee_id : row.requester_id;
    if (row.status === "accepted") friends.add(other);
    else if (row.addressee_id === currentUser.id) incoming.add(other);
    else outgoing.add(other);
  });
  return { rows: data || [], friends, incoming, outgoing };
}

function friendState(friendships, profileId) {
  if (profileId === currentUser.id) return "self";
  if (friendships.friends.has(profileId)) return "friend";
  if (friendships.incoming.has(profileId)) return "incoming";
  if (friendships.outgoing.has(profileId)) return "outgoing";
  return "none";
}

function personActionsHtml(profile, state) {
  const id = esc(profile.id);
  const messageBtn = `<button type="button" class="btn btn-small" data-action="message-person" data-id="${id}">${icon("message", "icon icon-sm")} Message</button>`;
  switch (state) {
    case "self":
      return `<button type="button" class="btn btn-small" data-action="edit-profile">${icon("edit", "icon icon-sm")} Edit profile</button>`;
    case "friend":
      return `${messageBtn}
        <button type="button" class="btn btn-small btn-ghost" data-action="unfriend" data-id="${id}">Unfriend</button>`;
    case "incoming":
      return `<button type="button" class="btn btn-small btn-primary" data-action="accept-friend" data-id="${id}">${icon("check", "icon icon-sm")} Accept</button>
        <button type="button" class="btn btn-small btn-ghost" data-action="decline-friend" data-id="${id}">Decline</button>`;
    case "outgoing":
      return `<span class="post-meta">Request sent</span>
        <button type="button" class="btn btn-small btn-ghost" data-action="cancel-request" data-id="${id}">Cancel</button>`;
    default:
      return `<button type="button" class="btn btn-small btn-primary" data-action="add-friend" data-id="${id}">${icon("userPlus", "icon icon-sm")} Add friend</button>
        ${messageBtn}`;
  }
}

function personRowHtml(profile, friendships) {
  const state = friendState(friendships, profile.id);
  return `<div class="person-row">
    ${avatarWithPresenceHtml(profile)}
    <div class="person-info">
      <button type="button" class="post-author truncate" title="${esc(profile.display_name)}" data-action="open-profile" data-id="${esc(profile.id)}" data-username="${esc(profile.username)}">${esc(profile.display_name)}</button>
      <div class="sub truncate" title="@${esc(profile.username)}${profile.hometown ? ` · ${esc(profile.hometown)}` : ""}">@${esc(profile.username)}${profile.hometown ? ` · ${esc(profile.hometown)}` : ""}${presenceTextHtml(profile.id, "presence-text", " · ")}</div>
    </div>
    <div class="person-actions">${personActionsHtml(profile, state)}</div>
  </div>`;
}

/* ---------------- Posts ---------------- */

async function enrichPosts(posts) {
  if (!posts.length) return [];
  const postIds = posts.map((p) => p.id);
  const sharedIds = posts.map((p) => p.shared_post_id).filter(Boolean);

  let sharedPosts = [];
  if (sharedIds.length) {
    // Row Level Security filters out shared originals you may not see.
    const { data, error } = await db.from("posts").select("*").in("id", sharedIds);
    if (error) throw error;
    sharedPosts = data || [];
  }

  const authorIds = [
    ...posts.map((p) => p.author_id),
    ...sharedPosts.map((p) => p.author_id),
  ];
  const profiles = await fetchProfiles(authorIds);
  const sharedById = new Map(sharedPosts.map((p) => [p.id, p]));

  const { data: reactionRows, error: reactionError } = await db
    .from("reactions").select("*").in("post_id", postIds);
  if (reactionError) throw reactionError;

  const { data: commentRows, error: commentError } = await db
    .from("comments").select("id, post_id").in("post_id", postIds);
  if (commentError) throw commentError;

  return posts.map((post) => {
    const reactions = (reactionRows || []).filter((r) => r.post_id === post.id);
    const counts = {};
    reactions.forEach((r) => { counts[r.reaction] = (counts[r.reaction] || 0) + 1; });
    const mine = reactions.find((r) => r.user_id === currentUser.id);
    const shared = post.shared_post_id ? sharedById.get(post.shared_post_id) : null;
    return {
      post,
      author: profiles.get(post.author_id) || null,
      shared,
      sharedAuthor: shared ? profiles.get(shared.author_id) || null : null,
      counts,
      myReaction: mine ? mine.reaction : null,
      commentCount: (commentRows || []).filter((c) => c.post_id === post.id).length,
    };
  });
}

function closePostReactionPickers(except) {
  document.querySelectorAll(".react-wrap.open").forEach((wrap) => {
    if (wrap === except) return;
    wrap.classList.remove("open");
    const btn = wrap.querySelector(".react-btn");
    if (btn) btn.setAttribute("aria-expanded", "false");
  });
}

function renderReactButton(btn, myReaction) {
  const [, emoji, label] = reactionMeta(myReaction || "like");
  btn.dataset.myReaction = myReaction || "";
  btn.className = `btn btn-small btn-action react-btn ${myReaction ? `active reacted-${myReaction}` : ""}`;
  btn.setAttribute("aria-pressed", String(Boolean(myReaction)));
  btn.setAttribute("aria-label", myReaction
    ? `You reacted ${label}. Tap to remove, long-press or hover for more reactions`
    : "Like this post. Long-press or hover for more reactions");
  btn.innerHTML = `${myReaction
    ? `<span class="react-btn-emoji" aria-hidden="true">${emoji}</span>`
    : icon("thumb", "icon icon-sm")}<span class="react-btn-label">${myReaction ? label : "Like"}</span>`;
  const wrap = btn.closest(".react-wrap");
  if (wrap) wrap.querySelectorAll(".react-choice").forEach((choice) => {
    const active = choice.dataset.reaction === myReaction;
    choice.classList.toggle("active", active);
    choice.setAttribute("aria-checked", String(active));
  });
}

function updateReactionSummary(card, previous, next) {
  if (!card) return;
  let counts = {};
  try { counts = JSON.parse(card.dataset.reactionCounts || "{}"); } catch { counts = {}; }
  if (previous) counts[previous] = Math.max(0, (counts[previous] || 0) - 1);
  if (next) counts[next] = (counts[next] || 0) + 1;
  card.dataset.reactionCounts = JSON.stringify(counts);
  const total = REACTIONS.reduce((sum, [key]) => sum + (counts[key] || 0), 0);
  let summary = card.querySelector(".reaction-counts");
  if (!total) { if (summary) summary.remove(); return; }
  const chips = REACTIONS.filter(([key]) => counts[key])
    .sort((a, b) => (counts[b[0]] || 0) - (counts[a[0]] || 0)).slice(0, 3)
    .map(([key, emoji, label]) => `<span class="reaction-chip reaction-${key}" title="${label}"><span class="reaction-emoji" aria-hidden="true">${emoji}</span><span>${counts[key]}</span></span>`)
    .join("");
  if (!summary) {
    summary = document.createElement("button");
    summary.type = "button";
    summary.className = "reaction-counts";
    summary.dataset.action = "view-reactions";
    summary.dataset.id = card.dataset.postCard;
    summary.title = "See who reacted";
    card.querySelector(".post-actions").before(summary);
  }
  summary.setAttribute("aria-label", `See who reacted (${total})`);
  summary.innerHTML = `${chips}<span class="reaction-total">${total} ${total === 1 ? "reaction" : "reactions"}</span>`;
}

/* Facebook-style: tap = Like/remove, picker choice = that reaction
   (choosing your current one removes it). Optimistic, rolls back. */
async function setPostReaction(btn, postId, next) {
  const previous = btn.dataset.myReaction || null;
  if (previous === next) next = null;
  const card = btn.closest("[data-post-card]");
  renderReactButton(btn, next);
  updateReactionSummary(card, previous, next);
  closePostReactionPickers();
  try {
    if (!next) {
      const { error } = await db.from("reactions").delete()
        .eq("post_id", postId).eq("user_id", currentUser.id);
      if (error) throw error;
    } else {
      const { error } = await db.from("reactions").upsert(
        { post_id: postId, user_id: currentUser.id, reaction: next },
        { onConflict: "post_id,user_id" });
      if (error) throw error;
    }
  } catch (error) {
    if (isNetworkError(error)) {
      try {
        await queueOutboxItem("post-reaction",
          { post_id: postId, reaction: next });
        toast("📴 Offline — reaction queued.");
        return;
      } catch (e) { /* roll back below */ }
    }
    renderReactButton(btn, previous);
    updateReactionSummary(card, next, previous);
    const msg = (error && error.message) || "";
    if (/reactions_reaction_check|check constraint|violates check/i.test(msg)) {
      toast("That reaction is not set up yet — the owner needs to run the post reactions update in Supabase.", true);
    } else {
      toast(friendlyError(error), true);
    }
  }
}

function postHtml(item) {
  const { post, author, shared, sharedAuthor, counts, myReaction, commentCount } = item;
  const authorName = author ? author.display_name : "Former member";
  const visibilityLabel = post.visibility === "friends"
    ? `${icon("users", "icon icon-xs")} Friends only`
    : `${icon("globe", "icon icon-xs")} Everyone`;
  const reactionTotal = REACTIONS.reduce((sum, [key]) => sum + (counts[key] || 0), 0);
  const reactionSummary = REACTIONS
    .filter(([key]) => counts[key])
    .sort((a, b) => (counts[b[0]] || 0) - (counts[a[0]] || 0))
    .slice(0, 3)
    .map(([key, emoji, label]) => `<span class="reaction-chip reaction-${key}" title="${label}"><span class="reaction-emoji" aria-hidden="true">${emoji}</span><span>${counts[key]}</span></span>`)
    .join("");

  let sharedHtml = "";
  if (post.shared_post_id) {
    if (shared) {
      sharedHtml = `<div class="shared-post">
        <div class="post-head">
          ${avatarHtml(sharedAuthor, "sm")}
          <div>
            <button type="button" class="post-author truncate" title="${esc(sharedAuthor ? sharedAuthor.display_name : "Former member")}" data-action="open-profile" data-id="${esc(shared.author_id)}" data-username="${esc(sharedAuthor ? sharedAuthor.username : "")}">${esc(sharedAuthor ? sharedAuthor.display_name : "Former member")}</button>
            <div class="post-meta">${esc(timeAgo(shared.created_at))}</div>
          </div>
        </div>
        ${shared.content ? `<p class="post-content">${esc(shared.content)}</p>` : ""}
        ${postMediaHtml(shared)}
      </div>`;
    } else {
      sharedHtml = `<div class="shared-post unavailable">
        This shared post is not available to you (it may be friends-only or deleted).
      </div>`;
    }
  }

  const [, myEmoji, myLabel] = reactionMeta(myReaction || "like");
  const reactionButton = `<span class="react-wrap">
    <button type="button" class="btn btn-small btn-action react-btn ${myReaction ? `active reacted-${myReaction}` : ""}"
      data-action="react" data-id="${esc(post.id)}" data-my-reaction="${esc(myReaction || "")}"
      aria-haspopup="menu" aria-expanded="false" aria-pressed="${Boolean(myReaction)}"
      aria-label="${myReaction ? `You reacted ${myLabel}. Tap to remove, long-press or hover for more reactions` : "Like this post. Long-press or hover for more reactions"}">
      ${myReaction ? `<span class="react-btn-emoji" aria-hidden="true">${myEmoji}</span>` : icon("thumb", "icon icon-sm")}
      <span class="react-btn-label">${myReaction ? myLabel : "Like"}</span>
    </button>
    <span class="react-picker" role="menu" aria-label="Choose a reaction">
      ${REACTIONS.map(([key, emoji, label]) => `<button type="button" role="menuitemradio"
        class="react-choice ${myReaction === key ? "active" : ""}" data-action="react-pick"
        data-id="${esc(post.id)}" data-reaction="${key}" data-label="${label}"
        aria-checked="${myReaction === key}" aria-label="${label}" title="${label}">
        <span class="react-choice-emoji" aria-hidden="true">${emoji}</span>
        <span class="react-choice-label">${label}</span>
      </button>`).join("")}
    </span>
  </span>`;

  return `<article class="card post-card" data-post-card="${esc(post.id)}" data-reaction-counts="${esc(JSON.stringify(counts))}">
    <div class="post-head">
      ${avatarHtml(author)}
      <div style="flex:1;min-width:0">
        <button type="button" class="post-author truncate" title="${esc(authorName)}" data-action="open-profile" data-id="${esc(post.author_id)}" data-username="${esc(author ? author.username : "")}">${esc(authorName)}</button>
        <div class="post-meta">@${esc(author ? author.username : "unknown")} · ${esc(timeAgo(post.created_at))} · ${visibilityLabel}</div>
      </div>
      ${post.author_id === currentUser.id
        ? `<button type="button" class="btn btn-small btn-ghost" data-action="edit-post" data-id="${esc(post.id)}" aria-label="Edit post" title="Edit post">${icon("edit", "icon icon-sm")} Edit</button>
           <button type="button" class="btn btn-small btn-ghost btn-icon-only" data-action="delete-post" data-id="${esc(post.id)}" data-media-path="${esc(post.media_path || "")}" aria-label="Delete post" title="Delete post">${icon("trash", "icon icon-sm")}</button>`
        : ""}
    </div>
    ${post.content ? `<p class="post-content">${esc(post.content)}</p>` : ""}
    ${postMediaHtml(post)}
    ${sharedHtml}
    ${reactionTotal ? `<button type="button" class="reaction-counts" data-action="view-reactions"
        data-id="${esc(post.id)}" aria-label="See who reacted (${reactionTotal})"
        title="See who reacted">${reactionSummary}<span class="reaction-total">${reactionTotal} ${reactionTotal === 1 ? "reaction" : "reactions"}</span></button>` : ""}
    <div class="post-actions">
      ${reactionButton}
      <button type="button" class="btn btn-small btn-action" data-action="toggle-comments" data-id="${esc(post.id)}">
        ${icon("comment", "icon icon-sm")} Comments${commentCount ? ` (${commentCount})` : ""}
      </button>
      <button type="button" class="btn btn-small btn-action" data-action="share-post" data-id="${esc(post.id)}"
        data-visibility="${esc(post.visibility)}">${icon("share", "icon icon-sm")} Share</button>
      ${post.author_id !== currentUser.id
        ? `<button type="button" class="btn btn-small btn-action" data-action="report-post"
             data-id="${esc(post.id)}" data-author="${esc(post.author_id)}"
             aria-label="Report this post" title="Report this post">${icon("flag", "icon icon-sm")} Report</button>`
        : ""}
    </div>
    <div class="comments" id="comments-${esc(post.id)}" hidden></div>
  </article>`;
}

/* Who reacted: clicking a post's reaction summary opens this list.
   Reactions are readable wherever the post is (reactions_select RLS),
   so this is a frontend-only query — no schema change. */
function reactionModalHtml(tab = "all") {
  const counts = { all: currentReactionRows.length };
  REACTIONS.forEach(([key]) => {
    counts[key] = currentReactionRows.filter((r) => r.reaction === key).length;
  });
  const tabs = [["all", "", "All"],
      ...REACTIONS.filter(([key]) => counts[key] || tab === key)]
    .map(([key, emoji, label]) => `<button type="button" class="reaction-tab ${tab === key ? "active" : ""}"
        data-action="reaction-tab" data-tab="${key}" aria-pressed="${tab === key}">
        ${emoji ? `<span class="reaction-emoji" aria-hidden="true">${emoji}</span>` : ""}
        ${label} <span class="reaction-tab-count">${counts[key] || 0}</span></button>`).join("");
  const rows = currentReactionRows.filter((r) => tab === "all" || r.reaction === tab);
  const labelFor = (key) => (REACTIONS.find(([k]) => k === key) || [])[2] || key;
  const noun = currentReactionKind === "comment" ? "comment" : "post";
  const list = rows.length ? rows.map((row) => {
    const profile = currentReactionProfiles.get(row.user_id);
    const name = profile ? profile.display_name : "Former member";
    return `<button type="button" class="reactor-row" data-action="open-profile"
        data-id="${esc(row.user_id)}" data-username="${esc(profile ? profile.username : "")}"
        aria-label="View ${esc(name)}'s profile">
      ${avatarHtml(profile)}
      <span class="reactor-info">
        <span class="reactor-name truncate" title="${esc(name)}">${esc(name)}${row.user_id === currentUser.id ? " (you)" : ""}</span>
        <span class="reactor-sub truncate">@${esc(profile ? profile.username : "unknown")} · ${esc(timeAgo(row.created_at))}</span>
      </span>
      <span class="reactor-badge reaction-${esc(row.reaction)}" title="${esc(labelFor(row.reaction))}">
        <span class="reaction-emoji" aria-hidden="true">${esc(reactionMeta(row.reaction)[1])}</span>
        <span>${esc(labelFor(row.reaction))}</span>
      </span>
    </button>`;
  }).join("") : `<div class="empty-state reactor-empty">
      <span class="empty-icon" aria-hidden="true">${icon("heart", "icon icon-lg")}</span>
      <h2>No reactions yet</h2>
      <p>${tab === "all" ? `Be the first to react to this ${noun}.` : "Nobody has reacted this way yet."}</p>
    </div>`;
  return `<h2>Reactions</h2>
    <div class="reaction-tabs" role="group" aria-label="Filter reactions">${tabs}</div>
    <div class="reactor-list">${list}</div>
    <div class="modal-actions">
      <button type="button" class="btn" data-close-modal-button>Close</button>
    </div>`;
}

async function openReactionsModal(postId) {
  currentReactionKind = "post";
  currentReactionPostId = postId;
  openModal(`<h2>Reactions</h2>${loadingHtml("Loading reactions…")}`);
  const { data, error } = await db
    .from("reactions").select("*").eq("post_id", postId)
    .order("created_at", { ascending: false }).limit(500);
  if (error) throw error;
  currentReactionRows = data || [];
  currentReactionProfiles = await fetchProfiles(currentReactionRows.map((r) => r.user_id));
  if (currentReactionPostId !== postId) return;
  openModal(reactionModalHtml("all"));
}

/* Who reacted to a comment/reply: same modal, comment_reactions rows. */
async function openCommentReactionsModal(commentId) {
  currentReactionKind = "comment";
  currentReactionPostId = commentId;
  openModal(`<h2>Reactions</h2>${loadingHtml("Loading reactions…")}`);
  const { data, error } = await db
    .from("comment_reactions").select("*").eq("comment_id", commentId)
    .order("created_at", { ascending: false }).limit(500);
  if (error) {
    if (isMissingCommentUpgrade(error)) {
      commentReactionsAvailable = false;
      closeModal();
      toast("Comment reactions are not set up yet — the owner needs to run the comment replies update in Supabase.", true);
      return;
    }
    throw error;
  }
  currentReactionRows = data || [];
  currentReactionProfiles = await fetchProfiles(currentReactionRows.map((r) => r.user_id));
  if (currentReactionPostId !== commentId) return;
  openModal(reactionModalHtml("all"));
}

async function postsListHtml(posts, emptyText, emptyTitle = "") {
  if (!posts.length) {
    return `<div class="card empty-state">
      <img class="empty-logo" src="assets/logo.svg" alt="" aria-hidden="true">
      ${emptyTitle ? `<h2>${esc(emptyTitle)}</h2>` : ""}
      <p>${esc(emptyText)}</p>
    </div>`;
  }
  const enriched = await enrichPosts(posts);
  return enriched.map(postHtml).join("");
}

function composerHtml() {
  const firstName = currentProfile.display_name.split(" ")[0];
  return `<section class="card composer" aria-label="Write a post">
    <form id="composer-form">
      <div class="composer-top">
        ${avatarHtml(currentProfile)}
        <label class="visually-hidden" for="composer-text">Write a post</label>
        <textarea id="composer-text" class="auto-grow" maxlength="5000" rows="1" data-max-height="220"
          placeholder="What's on your mind, ${esc(firstName)}?"></textarea>
      </div>
      <div id="composer-media-preview" ${composerMedia ? "" : "hidden"}>${mediaPreviewHtml(composerMedia, "composer-media-remove")}</div>
      <div class="composer-row">
        <button type="button" class="btn btn-small composer-attach" data-action="composer-media-attach"
          aria-label="Add a photo or video">${icon("image", "icon icon-sm")} Photo/Video</button>
        <input id="composer-media-input" type="file" class="visually-hidden"
          accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime"
          aria-label="Choose a photo or video">
        <label class="visibility-label" for="composer-visibility">
          ${icon("globe", "icon icon-sm")} Who can see this?</label>
        <select id="composer-visibility">
          <option value="everyone">Everyone on Mamar Tong</option>
          <option value="friends">Friends only</option>
        </select>
        <span class="spacer"></span>
        <button type="submit" class="btn btn-primary" id="composer-submit">${icon("send", "icon icon-sm")} Post</button>
      </div>
      <p class="composer-media-hint">One photo (up to 10 MB, shrunk automatically) or video (up to 50 MB) per post. Caption optional.</p>
    </form>
  </section>`;
}

/* ---------------- Views: Home, Friends, Search ---------------- */


function gameBannerHtml() {
  return `<a class="game-banner" href="https://mamar-cha-catcher.vercel.app" target="_blank" rel="noopener"
      aria-label="Play Cha Catcher, the Mamar Tong game">
    <span class="game-banner-icon">${icon("gamepad")}</span>
    <span class="game-banner-text"><strong>Cha Catcher</strong>
      <small>New game! Catch the cha, dodge the chilli.</small></span>
    <span class="badge game-new-badge">NEW</span>
    <span class="game-banner-play">Play</span>
  </a>
  <a class="game-banner game-banner-mithya" href="https://mamar-find-the-liar.vercel.app" target="_blank" rel="noopener"
      aria-label="Play Find the Liar, the Mamar Tong multiplayer lying game">
    <span class="game-banner-icon">${icon("gamepad")}</span>
    <span class="game-banner-text"><strong>Find the Liar 🤫</strong>
      <small>Multiplayer! 3-8 friends, one secret word, one liar.</small></span>
    <span class="badge game-new-badge">NEW</span>
    <span class="game-banner-play">Play</span>
  </a>
  <a class="game-banner game-banner-tycoon" href="https://cha-wala-tycoon.vercel.app" target="_blank" rel="noopener"
      aria-label="Play চা-ওয়ালা টাইকুন, the Mamar Tong tea stall tycoon game">
    <span class="game-banner-icon">${icon("gamepad")}</span>
    <span class="game-banner-text"><strong>চা-ওয়ালা টাইকুন 🍵</strong>
      <small>টং থেকে প্রিমিয়াম ক্যাফে — আউটলেট খুলুন সারা বাংলাদেশে</small></span>
    <span class="badge game-new-badge">NEW</span>
    <span class="game-banner-play">Play</span>
  </a>`;
}


function prefillScorePost(share) {
  const box = document.getElementById("composer-text");
  if (!box) return;
  const bits = [];
  if (share.rank) bits.push(`🏆 All-time rank #${share.rank}`);
  if (share.level) bits.push(`Level ${share.level}`);
  if (share.caught) bits.push(`Caught ${share.caught}`);
  if (share.combo) bits.push(`Best combo ×${share.combo}`);
  if (share.difficulty) {
    bits.push(share.difficulty[0].toUpperCase() + share.difficulty.slice(1));
  }
  box.value =
    `🍵 Cha Catcher-এ আমার score: ${share.score}! 🎮\n` +
    (bits.length ? `${bits.join(" · ")}\n` : "") +
    `কে আমাকে beat করতে পারবে? Home page-এর banner থেকে খেলো, অথবা direct: mamar-cha-catcher.vercel.app\n` +
    `Cha gorom, adda hok chorom ☕`;
  autoGrow(box);
  // Consume the deep link so a refresh does not refill the composer.
  history.replaceState(null, "", "#/home");
  currentRoutePath = "#/home";
  const composer = box.closest(".composer");
  if (composer) composer.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => box.focus({ preventScroll: true }), 350);
  toast("Your Cha Catcher score is ready — tap Post to share it 🍵");
}

async function renderHome(params = {}) {
  const token = renderToken;
  const cached = cachedViewHtml("home");
  // Instant paint: last feed (or skeletons), composer always fresh.
  paintViewHtml(cached || `${pageHeadHtml("Home", "Cha gorom, adda hok chorom — see what your people are sharing.")}
    ${gameBannerHtml()}${composerHtml()}<div id="feed">${feedSkeletonHtml()}</div>`);
  if (params.shareScore && params.shareScore.score > 0) {
    prefillScorePost(params.shareScore);
  }
  const { data, error } = await db
    .from("posts").select("*").order("created_at", { ascending: false }).limit(50);
  if (error) throw error;
  if (token !== renderToken || currentView !== "home") return;
  const feedHtml = await postsListHtml(
    data || [],
    "Write the first one above, then invite your friends to Mamar Tong.",
    "No posts yet"
  );
  if (token !== renderToken || currentView !== "home") return;
  const feed = document.getElementById("feed");
  if (!feed) return;
  // Swap only the feed, and only if it changed: composer text, scroll
  // position and already-loaded media stay exactly where they were.
  if (cleanHtmlForCache(feed.innerHTML) !== cleanHtmlForCache(feedHtml)) {
    feed.innerHTML = feedHtml;
  }
  rememberViewHtml("home", viewEl.innerHTML);
  const api = offlineApi();
  if (api) api.cacheSet("feed", data || []);
}

async function renderFriends() {
  const token = renderToken;
  paintViewHtml(cachedViewHtml("friends") ||
    `${pageHeadHtml("Friends", "Your people on Mamar Tong.", `<a class="btn btn-small btn-primary" href="#/search" data-nav="search">${icon("search", "icon icon-sm")} Search people</a>`)}${peopleSkeletonHtml()}`);
  const friendships = await loadFriendships();
  const { data: people, error } = await db
    .from("profiles").select(PROFILE_COLUMNS).neq("id", currentUser.id)
    .order("display_name").limit(200);
  if (error) throw error;
  (people || []).forEach((p) => profileCache.set(p.id, p));

  const byId = new Map((people || []).map((p) => [p.id, p]));
  const pick = (ids) => [...ids].map((id) => byId.get(id)).filter(Boolean);
  const incoming = pick(friendships.incoming);
  const friends = pick(friendships.friends);
  const outgoing = pick(friendships.outgoing);
  const suggestions = (people || []).filter(
    (p) => friendState(friendships, p.id) === "none"
  );

  const section = (title, list, emptyText) => `
    <section class="card"><h2>${esc(title)}</h2>
      ${list.length ? list.map((p) => personRowHtml(p, friendships)).join("")
                    : `<p class="post-meta">${esc(emptyText)}</p>`}
    </section>`;

  if (token !== renderToken || currentView !== "friends") return;
  const html = `${pageHeadHtml("Friends", "Your people on Mamar Tong.", `<a class="btn btn-small btn-primary" href="#/search" data-nav="search">${icon("search", "icon icon-sm")} Search people</a>`)}
    ${incoming.length ? section("Friend requests", incoming, "") : ""}
    ${section(`Your friends (${friends.length})`, friends,
      "No friends yet. Send a request below, or search for people.")}
    ${outgoing.length ? section("Requests you sent", outgoing, "") : ""}
    ${section("People on Mamar Tong", suggestions,
      "No new people to suggest right now. Share the website link so friends can join.")}
  `;
  if (cleanHtmlForCache(viewEl.innerHTML) !== cleanHtmlForCache(html)) paintViewHtml(html);
  rememberViewHtml("friends", viewEl.innerHTML);
}

async function renderSearch(params = {}) {
  const query = (params.q || "").trim();
  viewEl.innerHTML = `${pageHeadHtml("Search", "Find people and posts.")}
    <section class="card">
      <form id="search-form" role="search">
        <label for="search-input">Search people and posts</label>
        <div class="composer-row">
          <input id="search-input" type="search" value="${esc(query)}"
            placeholder="Try a name, @username, hometown, or a word from a post"
            autocomplete="off" enterkeyhint="search" style="flex:1">
          <button type="submit" class="btn btn-primary">${icon("search", "icon icon-sm")} Search</button>
        </div>
      </form>
    </section>
    <div id="search-results">${query ? loadingHtml("Searching…") : ""}</div>`;

  const input = document.getElementById("search-input");
  if (input && !query) input.focus();
  if (!query) {
    const friendships = await loadFriendships();
    const { data: people, error } = await db
      .from("profiles").select(PROFILE_COLUMNS).neq("id", currentUser.id)
      .order("created_at", { ascending: false }).limit(20);
    if (error) throw error;
    const box = document.getElementById("search-results");
    if (box && currentView === "search") {
      box.innerHTML = `<section class="card"><h2>Newest members</h2>
        ${(people || []).length
          ? people.map((p) => personRowHtml(p, friendships)).join("")
          : `<p class="post-meta">You are the first member. Share the link to invite friends.</p>`}
      </section>`;
    }
    return;
  }

  const escapeLike = (text) => text
    .replaceAll("\\", "").replaceAll("%", "").replaceAll("*", "")
    .replaceAll("_", "\\_");
  const like = `%${escapeLike(query)}%`;
  const usernameQuery = escapeLike(query.replace(/^@/, "").toLowerCase());
  const friendships = await loadFriendships();

  // Separate queries (merged below) so names with spaces or commas in the
  // search text cannot break PostgREST's or() filter syntax.
  const peopleQueries = await Promise.all([
    db.from("profiles").select(PROFILE_COLUMNS).ilike("display_name", like).limit(30),
    db.from("profiles").select(PROFILE_COLUMNS).ilike("username", `%${usernameQuery}%`).limit(30),
    db.from("profiles").select(PROFILE_COLUMNS).ilike("hometown", like).limit(30),
  ]);
  for (const result of peopleQueries) {
    if (result.error) throw result.error;
  }
  const peopleById = new Map();
  peopleQueries.forEach((result) =>
    (result.data || []).forEach((person) => peopleById.set(person.id, person)));
  const people = [...peopleById.values()];

  const { data: posts, error: postsError } = await db
    .from("posts").select("*").ilike("content", like)
    .order("created_at", { ascending: false }).limit(30);
  if (postsError) throw postsError;

  const box = document.getElementById("search-results");
  if (!box || currentView !== "search") return;
  box.innerHTML = `
    <section class="card"><h2>People</h2>
      ${(people || []).length
        ? people.map((p) => personRowHtml(p, friendships)).join("")
        : `<p class="post-meta">No people matched “${esc(query)}”.</p>`}
    </section>
    <h2 style="margin:18px 0 12px">Posts</h2>
    ${await postsListHtml(posts || [], `No posts matched “${query}”.`)}
  `;
}

/* ---------------- Views: Notifications ---------------- */

function notificationText(notification, actor) {
  const name = actor ? actor.display_name : "Someone";
  switch (notification.type) {
    case "friend_request": return `${name} sent you a friend request.`;
    case "friend_accepted": return `${name} accepted your friend request.`;
    case "comment": return `${name} commented on your post.`;
    case "comment_reply": return `${name} replied to your comment.`;
    case "reaction": return `${name} reacted to your post.`;
    case "comment_reaction": return `${name} reacted to your comment.`;
    case "message": return `${name} sent you a message.`;
    default: return `${name} did something on Mamar Tong.`;
  }
}

async function renderNotifications() {
  const token = renderToken;
  paintViewHtml(cachedViewHtml("notifications") ||
    `${pageHeadHtml("Notifications", "Friend requests, comments, reactions and messages.")}${notificationsSkeletonHtml()}`);
  const { data, error } = await db
    .from("notifications").select("*")
    .order("created_at", { ascending: false }).limit(50);
  if (error) throw error;
  const actors = await fetchProfiles((data || []).map((n) => n.actor_id));
  if (token !== renderToken || currentView !== "notifications") return;

  let html;
  if (!(data || []).length) {
    html = `${pageHeadHtml("Notifications", "Friend requests, comments, reactions and messages.")}${emptyHtml("bell", "Nothing yet. Friend requests, comments, reactions and messages will show up here.")}`;
  } else {
    const hasUnread = data.some((n) => !n.is_read);
    html = `${pageHeadHtml("Notifications", "Friend requests, comments, reactions and messages.")}
    <section class="card">
      ${hasUnread ? `<div class="notifications-actions">
        <button type="button" class="btn btn-small" data-action="mark-all-notifications">${icon("check", "icon icon-sm")} Mark all as read</button>
      </div>` : ""}
      ${data.map((n) => {
        const actor = actors.get(n.actor_id);
        return `<div class="notification-row ${n.is_read ? "" : "unread"}">
          ${avatarHtml(actor)}
          <div class="notification-text">
            ${esc(notificationText(n, actor))}
            <span class="post-meta">${esc(timeAgo(n.created_at))}</span>
          </div>
          <button type="button" class="btn btn-small" data-action="open-notification"
            data-id="${esc(n.id)}" data-type="${esc(n.type)}"
            data-actor="${esc(n.actor_id || "")}"
            data-conversation="${esc(n.conversation_id || "")}"
            data-comment="${esc(n.comment_id || "")}"
            data-post="${esc(n.post_id || "")}">Open</button>
        </div>`;
      }).join("")}
    </section>`;
  }
  if (cleanHtmlForCache(viewEl.innerHTML) !== cleanHtmlForCache(html)) paintViewHtml(html);
  rememberViewHtml("notifications", viewEl.innerHTML);
}

async function renderSinglePost(postId, commentId = "") {
  viewEl.innerHTML = `${pageHeadHtml("Post", "A post on Mamar Tong.")}${loadingHtml("Loading post…")}`;
  const { data, error } = await db.from("posts").select("*").eq("id", postId).maybeSingle();
  if (error) throw error;
  if (currentView !== "post") return;
  viewEl.innerHTML = `${pageHeadHtml("Post", "A post on Mamar Tong.")}
    ${data ? await postsListHtml([data], "")
           : emptyHtml("lock", "This post is not available to you. It may be friends-only or deleted.")}`;
  if (data && commentId) {
    highlightCommentId = commentId;
    const box = document.getElementById(`comments-${postId}`);
    if (box) {
      box.hidden = false;
      await loadComments(postId);
    }
  }
}

/* ---------------- Views: Profile ---------------- */

async function renderProfile(params = {}) {
  paintViewHtml(cachedViewHtml(viewCacheKeyFor("profile", params)) ||
    `${pageHeadHtml("Profile", "")}<section class="card" role="status" aria-label="Loading profile">${skeletonRowsHtml(3)}<span class="skeleton skeleton-media"></span></section>`);
  let profile = null;
  const key = params.username || params.id || "";
  if (!key) {
    profile = currentProfile;
  } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) {
    profile = await fetchProfile(key);
  } else {
    const { data, error } = await db.from("profiles").select(PROFILE_COLUMNS)
      .eq("username", key.replace(/^@/, "").toLowerCase()).maybeSingle();
    if (error) throw error;
    profile = data;
    if (profile) profileCache.set(profile.id, profile);
  }
  if (!profile) {
    viewEl.innerHTML = emptyHtml("user", "This profile could not be found.", "Profile not found");
    return;
  }
  const friendships = await loadFriendships();
  const isSelf = profile.id === currentUser.id;

  const { data: posts, error } = await db
    .from("posts").select("*").eq("author_id", profile.id)
    .order("created_at", { ascending: false }).limit(50);
  if (error) throw error;

  let friendsHtml = "";
  if (isSelf && friendships.friends.size) {
    const friendProfiles = await fetchProfiles([...friendships.friends]);
    friendsHtml = `<section class="card"><h2>Friends (${friendships.friends.size})</h2>
      ${[...friendProfiles.values()].map((p) => personRowHtml(p, friendships)).join("")}
    </section>`;
  }

  if (currentView !== "profile") return;
  document.title = `${profile.display_name} (@${profile.username}) · Mamar Tong`;
  viewEl.innerHTML = `
    <section class="card">
      ${coverHtml(profile)}
      <div class="profile-head">
        ${avatarWithPresenceHtml(profile, "lg")}
        <div class="who">
          <h1>${esc(profile.display_name)}</h1>
          <div class="profile-username">@${esc(profile.username)}
            ${profile.is_admin ? `<span class="admin-badge">${icon("shield", "icon icon-xs")} Admin</span>` : ""}</div>
          ${isSelf && showActiveStatus === false
            ? `<div class="presence-text">Active status off</div>`
            : `<div>${presenceTextHtml(profile.id)}</div>`}
        </div>
        <div class="person-actions">${personActionsHtml(profile, friendState(friendships, profile.id))}
          ${isSelf ? "" : `<button type="button" class="btn btn-small btn-ghost"
            data-action="report-user" data-id="${esc(profile.id)}"
            data-name="${esc(profile.display_name)}"
            aria-label="Report ${esc(profile.display_name)}" title="Report this person">${icon("flag", "icon icon-sm")} Report</button>`}
        </div>
      </div>
      ${profile.bio ? `<p class="profile-bio">${esc(profile.bio)}</p>` : ""}
      <p class="profile-facts">
        ${profile.hometown ? `${icon("pin", "icon icon-xs")} ${esc(profile.hometown)} · ` : ""}
        Joined ${esc(new Date(profile.created_at).toLocaleDateString(undefined, { month: "long", year: "numeric" }))}
      </p>
      ${isSelf ? `<hr><button type="button" class="btn" data-action="logout">${icon("logout", "icon icon-sm")} Log out</button>` : ""}
    </section>
    ${friendsHtml}
    <h2 style="margin:18px 0 12px">${isSelf ? "Your posts" : `Posts by ${esc(profile.display_name.split(" ")[0])}`}</h2>
    ${await postsListHtml(posts || [], isSelf ? "You have not posted yet." : "No posts to show here.")}
  `;
  rememberViewHtml(viewCacheKeyFor("profile", params), viewEl.innerHTML);
}

function colorSwatchesHtml(field, selected) {
  return `<div class="color-swatches" role="radiogroup" aria-label="${esc(field)} color">
    ${COLORS.map(([name, hex]) => `
      <button type="button" class="swatch ${selected.toLowerCase() === hex ? "selected" : ""}"
        style="background:${hex};color:${textColorFor(hex)}"
        data-action="pick-color" data-field="${esc(field)}" data-color="${hex}"
        data-color-name="${esc(name)}" title="${esc(name)}" aria-label="${esc(name)}"
        aria-checked="${selected.toLowerCase() === hex}" role="radio">${name === "Black" || name === "White" ? esc(name) : ""}</button>`).join("")}
  </div>`;
}

function colorName(hex) {
  const found = COLORS.find(([, value]) => value === String(hex).toLowerCase());
  return found ? found[0] : hex;
}

/* ---------------- Edit profile: picture + cover ----------------
   Uploads happen on Save (not immediately), so other edits are never
   lost: pick a photo -> crop in a modal (drag + zoom) -> preview ->
   Save uploads the cropped JPEG, then updates the profile row. */

let editProfileState = null;
let profileCrop = null;

function initEditProfileState() {
  if (editProfileState) {
    [editProfileState.pendingAvatarUrl, editProfileState.pendingCoverUrl]
      .forEach((url) => { if (url) URL.revokeObjectURL(url); });
  }
  const p = currentProfile;
  editProfileState = {
    mode: p.avatar_path ? "photo" : (p.avatar_preset ? "preset" : "initials"),
    preset: p.avatar_preset || null,
    pendingAvatarFile: null,
    pendingAvatarUrl: "",
    pendingCoverFile: null,
    pendingCoverUrl: "",
    coverRemoved: false,
  };
  return editProfileState;
}

function avatarPresetGridHtml() {
  const state = editProfileState;
  const tile = (preset) => `
    <button type="button" class="preset-tile ${state.mode === "preset" && state.preset === preset.id ? "selected" : ""}"
      data-action="pick-avatar-preset" data-preset="${preset.id}"
      role="radio" aria-checked="${state.mode === "preset" && state.preset === preset.id}"
      aria-label="${esc(preset.label)}" title="${esc(preset.label)}">
      <span class="preset-tile-art">${avatarPresetImg(preset, "preset-tile-img")}</span>
      <span class="preset-tile-check" aria-hidden="true">${icon("check", "icon icon-xs")}</span>
    </button>`;
  const group = (key, label) => `
    <div class="preset-group-label">${label}</div>
    <div class="preset-grid" role="radiogroup" aria-label="${label} character avatars">
      ${AVATAR_PRESETS.filter((preset) => preset.group === key).map(tile).join("")}
    </div>`;
  return `${group("boy", "Boy characters")}${group("girl", "Girl characters")}
    <button type="button" class="btn btn-small ${state.mode === "initials" ? "btn-primary" : ""}"
      id="avatar-initials-btn" data-action="pick-avatar-initials"
      aria-pressed="${state.mode === "initials"}">
      ${icon("user", "icon icon-sm")} Use my initials instead</button>`;
}

function coverPreviewHtml(profile) {
  const state = editProfileState;
  if (state && state.pendingCoverUrl) {
    return `<img class="cover-photo-img" alt="" src="${esc(state.pendingCoverUrl)}">`;
  }
  if (profile.cover_path && !(state && state.coverRemoved)) {
    return `<img class="cover-photo-img" alt="" loading="lazy"
      data-media-bucket="profile-media" data-media-path="${esc(profile.cover_path)}">`;
  }
  return "";
}

function refreshEditProfilePreviews() {
  const state = editProfileState;
  if (!state) return;
  const avatarBox = document.getElementById("avatar-preview");
  const coverBox = document.getElementById("cover-preview");
  const avatarColorInput = document.getElementById("edit-avatar-color");
  const coverColorInput = document.getElementById("edit-cover-color");
  if (avatarBox) {
    if (state.mode === "photo" && state.pendingAvatarUrl) {
      avatarBox.innerHTML = `<span class="avatar avatar-lg avatar-photo">
        <img class="avatar-photo-img" alt="" src="${esc(state.pendingAvatarUrl)}"></span>`;
    } else {
      avatarBox.innerHTML = avatarHtml({
        ...currentProfile,
        avatar_color: avatarColorInput ? avatarColorInput.value : currentProfile.avatar_color,
        avatar_path: state.mode === "photo" ? currentProfile.avatar_path : null,
        avatar_preset: state.mode === "preset" ? state.preset : null,
      }, "lg");
    }
  }
  if (coverBox) {
    coverBox.style.background = coverColorInput
      ? coverColorInput.value : currentProfile.cover_color;
    coverBox.innerHTML = coverPreviewHtml(currentProfile);
  }
  const removeAvatar = document.getElementById("avatar-remove-btn");
  if (removeAvatar) removeAvatar.hidden = state.mode !== "photo";
  const removeCover = document.getElementById("cover-remove-btn");
  if (removeCover) {
    removeCover.hidden = !(state.pendingCoverFile ||
      (currentProfile.cover_path && !state.coverRemoved));
  }
  document.querySelectorAll(".preset-tile").forEach((tile) => {
    const selected = state.mode === "preset" && state.preset === tile.dataset.preset;
    tile.classList.toggle("selected", selected);
    tile.setAttribute("aria-checked", String(selected));
  });
  const initialsBtn = document.getElementById("avatar-initials-btn");
  if (initialsBtn) {
    initialsBtn.classList.toggle("btn-primary", state.mode === "initials");
    initialsBtn.setAttribute("aria-pressed", String(state.mode === "initials"));
  }
}

/* Crop math (pure, unit-tested): the image is scaled to cover the frame,
   then zoomed; offsets pan it but it must always cover the frame.
   Returns the source rectangle to draw into the output canvas. */
function computeCropRect(naturalW, naturalH, frameW, frameH, zoom, offsetX, offsetY) {
  const scale0 = Math.max(frameW / naturalW, frameH / naturalH);
  const scale = scale0 * Math.max(1, zoom || 1);
  const dispW = naturalW * scale;
  const dispH = naturalH * scale;
  const maxOffX = Math.max(0, (dispW - frameW) / 2);
  const maxOffY = Math.max(0, (dispH - frameH) / 2);
  const offX = Math.min(maxOffX, Math.max(-maxOffX, offsetX || 0));
  const offY = Math.min(maxOffY, Math.max(-maxOffY, offsetY || 0));
  const left = (frameW - dispW) / 2 + offX;
  const top = (frameH - dispH) / 2 + offY;
  return {
    sx: -left / scale, sy: -top / scale,
    sw: frameW / scale, sh: frameH / scale,
    dispW, dispH, left, top, offX, offY, scale,
  };
}

function applyProfileCropTransform() {
  if (!profileCrop) return;
  const frame = document.getElementById("crop-frame");
  const img = document.getElementById("crop-img");
  if (!frame || !img) return;
  const rect = computeCropRect(
    profileCrop.naturalW, profileCrop.naturalH,
    frame.clientWidth, frame.clientHeight,
    profileCrop.zoom, profileCrop.offsetX, profileCrop.offsetY);
  profileCrop.offsetX = rect.offX;
  profileCrop.offsetY = rect.offY;
  img.style.width = `${rect.dispW}px`;
  img.style.height = `${rect.dispH}px`;
  img.style.left = `${rect.left}px`;
  img.style.top = `${rect.top}px`;
}

async function openProfileCrop(kind, file) {
  const type = (file.type || "").split(";")[0].toLowerCase();
  if (!["image/jpeg", "image/png", "image/webp"].includes(type)) {
    toast("Please choose a JPG, PNG, or WebP photo.", true);
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    toast(`That photo is ${formatBytes(file.size)} — the limit is 10 MB.`, true);
    return;
  }
  try {
    await assertMediaSignature(file);
  } catch (e) {
    toast("That file does not look like a real photo. Try another one.", true);
    return;
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  try {
    await new Promise((resolve, reject) => {
      img.onload = resolve; img.onerror = reject; img.src = url;
    });
  } catch (e) {
    URL.revokeObjectURL(url);
    toast("That photo could not be opened. Try another one.", true);
    return;
  }
  profileCrop = {
    kind, url, img,
    naturalW: img.naturalWidth, naturalH: img.naturalHeight,
    zoom: 1, offsetX: 0, offsetY: 0,
  };
  const isAvatar = kind === "avatar";
  openModal(`<div class="crop-modal">
    <h2>${isAvatar ? "Crop profile picture" : "Crop cover photo"}</h2>
    <p class="post-meta">Drag the photo to position it, use the slider to zoom.</p>
    <div id="crop-frame" class="crop-frame ${isAvatar ? "crop-frame-avatar" : "crop-frame-cover"}">
      <img id="crop-img" alt="" src="${esc(url)}" draggable="false">
    </div>
    <label class="crop-zoom-label" for="crop-zoom">Zoom</label>
    <input id="crop-zoom" type="range" min="1" max="3" step="0.01" value="1"
      aria-label="Zoom">
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" data-action="crop-cancel">Cancel</button>
      <button type="button" class="btn btn-primary" data-action="crop-confirm">
        ${icon("check", "icon icon-sm")} Use this photo</button>
    </div>
  </div>`);
  const frame = document.getElementById("crop-frame");
  let drag = null;
  frame.addEventListener("pointerdown", (event) => {
    drag = { x: event.clientX, y: event.clientY,
      offsetX: profileCrop.offsetX, offsetY: profileCrop.offsetY };
    frame.setPointerCapture(event.pointerId);
  });
  frame.addEventListener("pointermove", (event) => {
    if (!drag || !profileCrop) return;
    profileCrop.offsetX = drag.offsetX + (event.clientX - drag.x);
    profileCrop.offsetY = drag.offsetY + (event.clientY - drag.y);
    applyProfileCropTransform();
  });
  const endDrag = () => { drag = null; };
  frame.addEventListener("pointerup", endDrag);
  frame.addEventListener("pointercancel", endDrag);
  applyProfileCropTransform();
}

function closeProfileCrop() {
  if (profileCrop && profileCrop.url) URL.revokeObjectURL(profileCrop.url);
  profileCrop = null;
  closeModal();
}

async function confirmProfileCrop() {
  if (!profileCrop || !editProfileState) return;
  const crop = profileCrop;
  const frame = document.getElementById("crop-frame");
  const isAvatar = crop.kind === "avatar";
  const outW = isAvatar ? 512 : 1600;
  const outH = isAvatar ? 512 : 900;
  const rect = computeCropRect(
    crop.naturalW, crop.naturalH, frame.clientWidth, frame.clientHeight,
    crop.zoom, crop.offsetX, crop.offsetY);
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  canvas.getContext("2d").drawImage(
    crop.img, rect.sx, rect.sy, rect.sw, rect.sh, 0, 0, outW, outH);
  const blob = await new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", 0.88));
  if (!blob) {
    toast("That photo could not be prepared. Try another one.", true);
    return;
  }
  const file = new File([blob], isAvatar ? "avatar.jpg" : "cover.jpg",
    { type: "image/jpeg" });
  if (isAvatar) {
    if (editProfileState.pendingAvatarUrl) {
      URL.revokeObjectURL(editProfileState.pendingAvatarUrl);
    }
    editProfileState.pendingAvatarFile = file;
    editProfileState.pendingAvatarUrl = URL.createObjectURL(file);
    editProfileState.mode = "photo";
  } else {
    if (editProfileState.pendingCoverUrl) {
      URL.revokeObjectURL(editProfileState.pendingCoverUrl);
    }
    editProfileState.pendingCoverFile = file;
    editProfileState.pendingCoverUrl = URL.createObjectURL(file);
    editProfileState.coverRemoved = false;
  }
  closeProfileCrop();
  refreshEditProfilePreviews();
  toast(isAvatar
    ? "Profile picture ready — tap Save changes to apply it."
    : "Cover photo ready — tap Save changes to apply it.");
}

function renderEditProfile() {
  const p = currentProfile;
  const state = initEditProfileState();
  viewEl.innerHTML = `${pageHeadHtml("Edit profile", "How you appear on Mamar Tong.")}
    <section class="card">
      <div class="profile-preview-cover" id="cover-preview" style="background:${esc(p.cover_color)}">${coverPreviewHtml(p)}</div>
      <div style="margin:-34px 0 14px 10px" id="avatar-preview">${avatarHtml(p, "lg")}</div>
      <form id="edit-profile-form">
        <section class="edit-section" aria-labelledby="edit-picture-heading">
          <h2 id="edit-picture-heading">Profile picture</h2>
          <p class="hint">Upload your own photo, pick a boy or girl character,
            or use your initials on a color. Photo wins over character.</p>
          <div class="edit-media-actions">
            <button type="button" class="btn" data-action="upload-avatar-photo">
              ${icon("image", "icon icon-sm")} Upload photo</button>
            <button type="button" class="btn btn-ghost" id="avatar-remove-btn"
              data-action="remove-avatar-photo" ${state.mode === "photo" ? "" : "hidden"}>
              ${icon("trash", "icon icon-sm")} Remove photo</button>
          </div>
          <input id="profile-avatar-input" type="file" class="visually-hidden"
            accept="image/jpeg,image/png,image/webp" aria-label="Upload profile picture">
          ${avatarPresetGridHtml()}
          <div class="field">
            <label>Initials color</label>
            ${colorSwatchesHtml("avatar", p.avatar_color)}
            <div class="swatch-name" id="avatar-color-name">${esc(colorName(p.avatar_color))}</div>
            <input type="hidden" id="edit-avatar-color" value="${esc(p.avatar_color)}">
          </div>
        </section>
        <section class="edit-section" aria-labelledby="edit-cover-heading">
          <h2 id="edit-cover-heading">Cover photo</h2>
          <p class="hint">A wide photo for the top of your profile
            (cropped to 1600×900), or keep a cover color.</p>
          <div class="edit-media-actions">
            <button type="button" class="btn" data-action="upload-cover-photo">
              ${icon("image", "icon icon-sm")} Upload cover photo</button>
            <button type="button" class="btn btn-ghost" id="cover-remove-btn"
              data-action="remove-cover-photo" ${p.cover_path ? "" : "hidden"}>
              ${icon("trash", "icon icon-sm")} Remove cover photo</button>
          </div>
          <input id="profile-cover-input" type="file" class="visually-hidden"
            accept="image/jpeg,image/png,image/webp" aria-label="Upload cover photo">
          <div class="field">
            <label>Cover color</label>
            ${colorSwatchesHtml("cover", p.cover_color)}
            <div class="swatch-name" id="cover-color-name">${esc(colorName(p.cover_color))}</div>
            <input type="hidden" id="edit-cover-color" value="${esc(p.cover_color)}">
          </div>
        </section>
        <section class="edit-section" aria-labelledby="edit-about-heading">
          <h2 id="edit-about-heading">About you</h2>
          <div class="field">
            <label for="edit-name">Name</label>
            <input id="edit-name" type="text" maxlength="80" value="${esc(p.display_name)}" required>
          </div>
          <div class="field">
            <label for="edit-username">Username</label>
            <input id="edit-username" type="text" maxlength="30" value="${esc(p.username)}"
              pattern="[a-z0-9_]{3,30}" required>
            <div class="hint">Lowercase letters, numbers and underscores, 3–30 characters.</div>
          </div>
          <div class="field">
            <label for="edit-bio">Bio</label>
            <textarea id="edit-bio" class="auto-grow" data-max-height="180" maxlength="300" rows="2">${esc(p.bio)}</textarea>
          </div>
          <div class="field">
            <label for="edit-hometown">Hometown</label>
            <input id="edit-hometown" type="text" maxlength="80" value="${esc(p.hometown)}">
          </div>
        </section>
        <div class="composer-row">
          <button type="submit" class="btn btn-primary">${icon("check", "icon icon-sm")} Save changes</button>
          <button type="button" class="btn btn-ghost" data-nav="profile">Cancel</button>
        </div>
      </form>
    </section>`;
  refreshEditProfilePreviews();
}

/* ---------------- Views: Inbox & chat ---------------- */

function memberRowFor(memberRows, userId) {
  return (memberRows || []).find((m) => m.user_id === userId) || null;
}

function chatDisplayName(userId, profiles, memberRows = currentChatMembers) {
  const row = memberRowFor(memberRows, userId);
  if (row && row.nickname && row.nickname.trim()) return row.nickname.trim();
  const profile = profiles && profiles.get(userId);
  return profile ? profile.display_name : "Former member";
}

function messageSnippet(content, max = 90) {
  const clean = String(content || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

async function loadConversations() {
  const { data: myMemberships, error: memberError } = await db
    .from("conversation_members").select("*").eq("user_id", currentUser.id);
  if (memberError) throw memberError;
  if (!(myMemberships || []).length) return [];

  const convIds = myMemberships.map((m) => m.conversation_id);
  const myReadAt = new Map(myMemberships.map((m) => [m.conversation_id, m.last_read_at]));

  const { data: conversations, error: convError } = await db
    .from("conversations").select("*").in("id", convIds);
  if (convError) throw convError;

  const { data: allMembers, error: allMembersError } = await db
    .from("conversation_members").select("*").in("conversation_id", convIds);
  if (allMembersError) throw allMembersError;

  const profiles = await fetchProfiles((allMembers || []).map((m) => m.user_id));

  const { data: recentMessages, error: messageError } = await db
    .from("messages").select("*").in("conversation_id", convIds)
    .order("created_at", { ascending: false }).limit(400);
  if (messageError) throw messageError;

  // Our device just received these conversations: mark delivery (throttled,
  // and silently skipped until the message-status migration is run).
  convIds.forEach((id) => { markDelivered(id).catch(() => {}); });

  const items = await Promise.all((conversations || []).map(async (conversation) => {
    const members = (allMembers || [])
      .filter((m) => m.conversation_id === conversation.id)
      .map((m) => profiles.get(m.user_id))
      .filter(Boolean);
    const messages = (recentMessages || [])
      .filter((m) => m.conversation_id === conversation.id);
    const lastMessage = messages[0] || null;
    // Exact unread count per conversation (not limited by the preview query).
    const { count } = await db
      .from("messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", conversation.id)
      .neq("sender_id", currentUser.id)
      .gt("created_at", myReadAt.get(conversation.id) || "1970-01-01T00:00:00Z");
    const unread = count || 0;
    const others = members.filter((m) => m.id !== currentUser.id);
    const memberRows = (allMembers || [])
      .filter((m) => m.conversation_id === conversation.id);
    const title = conversation.is_group
      ? (conversation.name || "Group chat")
      : (others[0]
        ? chatDisplayName(others[0].id, profiles, memberRows)
        : "Former member");
    return { conversation, members, memberRows, others, lastMessage, unread, title };
  }));
  const sorted = items.sort((a, b) => {
    const aTime = a.lastMessage ? a.lastMessage.created_at : a.conversation.created_at;
    const bTime = b.lastMessage ? b.lastMessage.created_at : b.conversation.created_at;
    return new Date(bTime) - new Date(aTime);
  });
  const api = offlineApi();
  if (api) api.cacheSet("inbox", sorted.map((i) => ({
    conversation: i.conversation, title: i.title, unread: i.unread,
    lastMessage: i.lastMessage, memberIds: i.members.map((m) => m.id),
  })));
  return sorted;
}

/* Message status: Sent -> Delivered -> Seen.
   Seen uses other members' last_read_at; Delivered uses last_delivered_at
   (absent until supabase/migrations/20261227_message_status.sql is run, in
   which case status gracefully shows Sent/Seen only). */
async function markDelivered(conversationId) {
  if (!db || !deliveredRpcAvailable || !conversationId) return;
  const last = deliveredMarkedAt.get(conversationId) || 0;
  if (Date.now() - last < 20000) return;
  deliveredMarkedAt.set(conversationId, Date.now());
  const { error } = await db.rpc("mark_conversation_delivered", { conv_id: conversationId });
  if (error) {
    // Function/column not there yet (migration not run): stop trying.
    deliveredRpcAvailable = false;
  }
}

function messageStatus(message, memberRows, profiles, isGroup) {
  if (message.queued) return { key: "queued", label: "⏳ Pending — will send when online" };
  if (message.pending) return { key: "sending", label: "Sending…" };
  const created = new Date(message.created_at).getTime();
  const others = (memberRows || []).filter((m) => m.user_id !== currentUser.id);
  const atOrAfter = (value) => value && new Date(value).getTime() >= created;
  const seenBy = others.filter((m) => atOrAfter(m.last_read_at));
  const deliveredBy = others.filter(
    (m) => atOrAfter(m.last_delivered_at) || atOrAfter(m.last_read_at));
  const names = (rows) => rows.map((m) =>
    chatDisplayName(m.user_id, profiles, memberRows));
  if (isGroup) {
    if (seenBy.length && seenBy.length >= others.length) {
      return { key: "seen", label: "Seen by everyone", detail: names(seenBy).join(", ") };
    }
    if (seenBy.length) {
      const seenNames = names(seenBy);
      return {
        key: "seen",
        label: seenNames.length <= 2 ? `Seen by ${seenNames.join(", ")}` : `Seen by ${seenBy.length}`,
        detail: seenNames.join(", "),
      };
    }
    if (others.length && deliveredBy.length >= others.length) {
      return { key: "delivered", label: "Delivered", detail: names(deliveredBy).join(", ") };
    }
    return { key: "sent", label: "Sent", detail: "" };
  }
  if (seenBy.length) return { key: "seen", label: "Seen", detail: "" };
  if (deliveredBy.length) return { key: "delivered", label: "Delivered", detail: "" };
  return { key: "sent", label: "Sent", detail: "" };
}

function messageStatusHtml(message, memberRows, profiles, isGroup) {
  const status = messageStatus(message, memberRows, profiles, isGroup);
  const tick = (status.key === "sending" || status.key === "queued") ? icon("clock", "icon icon-xs")
    : status.key === "sent" ? icon("check", "icon icon-xs")
    : icon("checkDouble", "icon icon-xs");
  return `<span class="message-status status-${status.key}" title="${esc(status.detail || status.label)}"
    aria-label="Message status: ${esc(status.label)}">${tick}<span>${esc(status.label)}</span></span>`;
}

function conversationRowsHtml(conversations, activeId = "", query = "") {
  if (!conversations.length) {
    return query
      ? `<div class="empty-state inbox-empty">
          <span class="empty-icon" aria-hidden="true">${icon("search", "icon icon-lg")}</span>
          <h2>No chats found</h2>
          <p>No conversation matches “${esc(query)}”. Try a name or @username.</p>
        </div>`
      : `<div class="empty-state inbox-empty">
          <img class="empty-logo" src="assets/logo.svg" alt="" aria-hidden="true">
          <h2>No chats yet</h2>
          <p>Start a private chat with a friend, or create a group for the whole adda.</p>
        </div>`;
  }
  return conversations.map((item) => {
    const { conversation, others, lastMessage, unread, title } = item;
    const senderName = lastMessage && conversation.is_group &&
      lastMessage.sender_id !== currentUser.id
      ? chatDisplayName(lastMessage.sender_id,
          new Map(item.members.map((m) => [m.id, m])), item.memberRows || [])
      : "";
    const preview = lastMessage
      ? `${lastMessage.sender_id === currentUser.id ? "You: " : senderName ? `${senderName.split(" ")[0]}: ` : ""}${messagePreviewText(lastMessage)}`
      : "No messages yet — say salaam!";
    const avatar = conversation.is_group
      ? groupAvatarWithPresenceHtml(others.map((m) => m.id))
      : avatarWithPresenceHtml(others[0]);
    const presenceHtml = conversation.is_group
      ? `<span class="presence-text" data-presence-group="${esc(others.map((m) => m.id).join(","))}"></span>`
      : (others[0] ? presenceTextHtml(others[0].id) : "");
    const when = lastMessage ? lastMessage.created_at : conversation.created_at;
    return `<a class="conversation-row ${conversation.id === activeId ? "active" : ""} ${unread ? "has-unread" : ""}"
        href="#/inbox/${esc(conversation.id)}" data-action="open-conversation" data-id="${esc(conversation.id)}"
        aria-label="Chat with ${esc(title)}${unread ? `, ${unread} unread` : ""}">
      <span class="conversation-avatar">${avatar}</span>
      <span class="conversation-info">
        <span class="name"><span class="truncate" title="${esc(title)}">${esc(title)}</span>${presenceHtml}</span>
        <span class="preview ${unread ? "unread" : ""}" title="${esc(preview)}">${esc(preview)}</span>
      </span>
      <span class="conversation-side">
        <span class="conversation-time ${unread ? "unread" : ""}">${esc(conversationTime(when))}</span>
        ${unread ? `<span class="badge conversation-badge">${unread > 99 ? "99+" : unread}</span>` : ""}
      </span>
    </a>`;
  }).join("");
}

function inboxActionsHtml() {
  return `<button type="button" class="btn btn-small btn-primary" data-action="new-private-chat" aria-label="New private chat">${icon("message", "icon icon-sm")}<span>New chat</span></button>
    <button type="button" class="btn btn-small" data-action="new-group-chat" aria-label="Create group chat">${icon("users", "icon icon-sm")}<span>Group chat</span></button>`;
}

/* Instagram-style inbox panel: search on top, then the Messages list.
   Used on the Inbox page and as the left pane beside an open chat. */
function inboxPanelHtml(conversations, activeId = "") {
  return `<section class="card inbox-list inbox-panel" aria-label="Conversations"
      data-active-conversation="${esc(activeId)}">
    <div class="inbox-panel-head">
      <div class="inbox-search search-field">
        ${icon("search", "icon icon-sm search-field-icon")}
        <label class="visually-hidden" for="inbox-search">Search conversations or people</label>
        <input id="inbox-search" type="search" autocomplete="off"
          placeholder="Search chats or people…" enterkeyhint="search">
      </div>
      <div class="inbox-panel-actions">${inboxActionsHtml()}</div>
      <h2 class="inbox-section-title">Messages</h2>
    </div>
    <div class="inbox-conversation-list" id="inbox-conversation-list">
      ${conversationRowsHtml(conversations, activeId)}
    </div>
    <div class="inbox-people-results" id="inbox-people-results"></div>
  </section>`;
}

function filterConversations(conversations, query) {
  const q = query.trim().toLowerCase().replace(/^@/, "");
  if (!q) return conversations;
  return conversations.filter((item) => {
    const haystack = [
      item.title,
      item.lastMessage ? messagePreviewText(item.lastMessage) : "",
      ...item.members.map((m) => `${m.display_name} ${m.username}`),
      ...(item.memberRows || []).map((m) => m.nickname || ""),
    ].join(" ").toLowerCase();
    return haystack.includes(q);
  });
}

async function searchInboxPeople(query, seq) {
  const box = document.getElementById("inbox-people-results");
  if (!box) return;
  const q = query.trim().replace(/^@/, "");
  if (q.length < 2) { box.innerHTML = ""; return; }
  const pattern = `%${q.replace(/[%_,()\\]/g, "")}%`;
  const { data, error } = await db
    .from("profiles").select(PROFILE_COLUMNS).neq("id", currentUser.id)
    .or(`display_name.ilike.${pattern},username.ilike.${pattern}`)
    .order("display_name").limit(8);
  if (error || seq !== inboxSearchSeq) return;
  const people = data || [];
  box.innerHTML = people.length ? `<h2 class="inbox-section-title">People</h2>` +
    people.map((person) => `<div class="conversation-row person-result">
      <span class="conversation-avatar">${avatarWithPresenceHtml(person)}</span>
      <span class="conversation-info">
        <span class="name"><span class="truncate" title="${esc(person.display_name)}">${esc(person.display_name)}</span>${presenceTextHtml(person.id)}</span>
        <span class="preview">@${esc(person.username)}</span>
      </span>
      <button type="button" class="btn btn-small btn-primary"
        data-action="message-person" data-id="${esc(person.id)}">Chat</button>
    </div>`).join("") : "";
  queuePresenceRefresh();
}

function inboxPageHtml(conversations) {
  return `${pageHeadHtml("Inbox", "Private chats and group adda.")}
    <div class="inbox-layout">
      ${inboxPanelHtml(conversations)}
      <section class="card inbox-placeholder" aria-hidden="true">
        <div class="empty-state">
          <img class="empty-logo" src="assets/logo.svg" alt="">
          <h2>Your adda, in your pocket</h2>
          <p>Pick a conversation, search for a friend above, or start a new private or group chat. Cha gorom, adda hok chorom.</p>
        </div>
      </section>
    </div>`;
}

async function renderInbox() {
  const token = renderToken;
  // Instant paint from cache; fresh list swaps in quietly below.
  paintViewHtml(cachedViewHtml("inbox") ||
    `${pageHeadHtml("Inbox", "Private chats and group adda.")}${inboxSkeletonHtml()}`);
  const conversations = await loadConversations();
  if (token !== renderToken || currentView !== "inbox") return;
  currentConversations = conversations;
  const search = document.getElementById("inbox-search");
  const query = search ? search.value.trim() : "";
  if (query) {
    // User is searching: update only the rows, keep input + focus.
    const list = document.getElementById("inbox-conversation-list");
    if (list) list.innerHTML = conversationRowsHtml(filterConversations(conversations, query));
  } else {
    const html = inboxPageHtml(conversations);
    if (cleanHtmlForCache(viewEl.innerHTML) !== cleanHtmlForCache(html)) paintViewHtml(html);
  }
  rememberViewHtml("inbox", inboxPageHtml(conversations));
  queuePresenceRefresh();
}

/* Realtime inbox refresh: update the list in place instead of a full
   navigate() (which used to flash the loading screen on every message). */
let inboxRefreshInFlight = null;
function refreshInboxInPlace() {
  if (currentView !== "inbox") return Promise.resolve();
  if (inboxRefreshInFlight) return inboxRefreshInFlight;
  inboxRefreshInFlight = renderInbox()
    .catch(() => {})
    .finally(() => { inboxRefreshInFlight = null; });
  return inboxRefreshInFlight;
}

async function peoplePickerList(excludeIds = []) {
  const { data, error } = await db
    .from("profiles").select(PROFILE_COLUMNS).neq("id", currentUser.id)
    .order("display_name").limit(200);
  if (error) throw error;
  return (data || []).filter((p) => !excludeIds.includes(p.id));
}

async function openNewPrivateChat() {
  openModal(`<h2>New private chat</h2>${loadingHtml("Loading people…")}`);
  const people = await peoplePickerList();
  openModal(`<h2>New private chat</h2>
    <p class="post-meta">Choose who to message privately.</p>
    ${people.length ? people.map((p) => `
      <div class="person-row">
        ${avatarWithPresenceHtml(p)}
        <div class="person-info">
          <div class="name">${esc(p.display_name)}</div>
          <div class="sub">@${esc(p.username)}${presenceTextHtml(p.id, "presence-text", " · ")}</div>
        </div>
        <button type="button" class="btn btn-small btn-primary"
          data-action="message-person" data-id="${esc(p.id)}">Chat</button>
      </div>`).join("")
      : `<p>No other members yet. Share the Mamar Tong link so friends can join first.</p>`}
    <div class="modal-actions">
      <button type="button" class="btn" data-close-modal-button>Close</button>
    </div>`);
}

async function openNewGroupChat() {
  openModal(`<h2>Create group chat</h2>${loadingHtml("Loading people…")}`);
  const people = await peoplePickerList();
  openModal(`<h2>Create group chat</h2>
    <form id="group-form">
      <div class="field">
        <label for="group-name">Group name</label>
        <input id="group-name" type="text" maxlength="80" required
          placeholder="e.g. Evening Adda">
      </div>
      <div class="field">
        <label>Add people</label>
        <div class="checkbox-list">
          ${people.length ? people.map((p) => `
            <label>
              <input type="checkbox" name="group-member" value="${esc(p.id)}">
              ${avatarHtml(p, "sm")}
              <span><strong>${esc(p.display_name)}</strong> <span class="post-meta">@${esc(p.username)}</span></span>
            </label>`).join("")
            : `<p class="post-meta">No other members yet. Share the link so friends can join first.</p>`}
        </div>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal-button>Cancel</button>
        <button type="submit" class="btn btn-primary" ${people.length ? "" : "disabled"}>Create group</button>
      </div>
    </form>`);
}

async function openAddGroupMember(conversationId, memberIds) {
  openModal(`<h2>Add people to group</h2>${loadingHtml("Loading people…")}`);
  const people = await peoplePickerList(memberIds);
  openModal(`<h2>Add people to group</h2>
    <p class="post-meta">New members see messages from when they join — not the earlier history.</p>
    ${people.length ? people.map((p) => `
      <div class="person-row">
        ${avatarWithPresenceHtml(p)}
        <div class="person-info">
          <div class="name">${esc(p.display_name)}</div>
          <div class="sub">@${esc(p.username)}${presenceTextHtml(p.id, "presence-text", " · ")}</div>
        </div>
        <button type="button" class="btn btn-small btn-primary"
          data-action="add-group-member" data-id="${esc(conversationId)}"
          data-member="${esc(p.id)}">Add</button>
      </div>`).join("")
      : `<p>Everyone on Mamar Tong is already in this group.</p>`}
    <div class="modal-actions">
      <button type="button" class="btn" data-close-modal-button>Done</button>
    </div>`);
}

function messageReactionsHtml(message, reactionsByMessage, profiles, memberRows) {
  const rows = (reactionsByMessage && reactionsByMessage.get(message.id)) || [];
  if (!rows.length) return "";
  const counts = new Map();
  rows.forEach((row) => counts.set(row.reaction, (counts.get(row.reaction) || 0) + 1));
  const emojis = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([emoji]) => emoji).join("");
  const names = rows.map((row) =>
    `${chatDisplayName(row.user_id, profiles, memberRows)} ${row.reaction}`).join(", ");
  return `<button type="button" class="message-reaction-pill"
      data-action="view-message-reactions" data-id="${esc(message.id)}"
      title="${esc(names)}" aria-label="${rows.length} reaction${rows.length === 1 ? "" : "s"}: ${esc(names)}">
    <span aria-hidden="true">${esc(emojis)}</span><span>${rows.length}</span>
  </button>`;
}

function quotedMessageHtml(message, messagesById, profiles, memberRows) {
  if (!message.reply_to_id) return "";
  const original = messagesById && messagesById.get(message.reply_to_id);
  if (!original) {
    return `<div class="message-quote unavailable">
      <span class="message-quote-name">Replied to a message</span>
      <span class="message-quote-text">Original message is not loaded</span>
    </div>`;
  }
  const name = original.sender_id === currentUser.id
    ? "You" : chatDisplayName(original.sender_id, profiles, memberRows);
  return `<button type="button" class="message-quote"
      data-action="jump-message" data-id="${esc(original.id)}"
      aria-label="Jump to the message from ${esc(name)}">
    <span class="message-quote-name">${esc(name)}</span>
    <span class="message-quote-text">${esc(messageSnippet(messagePreviewText(original), 110))}</span>
  </button>`;
}

function messagesHtml(messages, profiles, isGroup, memberRows = currentChatMembers,
    reactionsByMessage = currentMessageReactions) {
  if (!messages.length) {
    return `<div class="empty-state chat-empty">
      <img class="empty-logo" src="assets/logo.svg" alt="" aria-hidden="true">
      <h2>No messages yet</h2>
      <p>Pour the first cha — say something!</p>
    </div>`;
  }
  const messagesById = new Map(messages.map((m) => [m.id, m]));
  const lastOwnIndex = messages.map((m) => m.sender_id)
    .lastIndexOf(currentUser.id);
  let previousDay = "";
  return messages.map((message, index) => {
    const mine = message.sender_id === currentUser.id;
    const sender = profiles.get(message.sender_id);
    const senderName = chatDisplayName(message.sender_id, profiles, memberRows);
    const prev = messages[index - 1];
    const next = messages[index + 1];
    const groupedWith = (other) => other &&
      other.sender_id === message.sender_id &&
      sameLocalDay(other.created_at, message.created_at) &&
      Math.abs(new Date(other.created_at) - new Date(message.created_at)) < 5 * 60 * 1000;
    const groupStart = !groupedWith(prev);
    const groupEnd = !groupedWith(next);
    const groupClass = groupStart && groupEnd ? "group-single"
      : groupStart ? "group-start" : groupEnd ? "group-end" : "group-middle";
    const day = new Date(message.created_at).toDateString();
    const separator = day !== previousDay
      ? `<div class="date-separator" role="separator"><span>${esc(dateSeparatorLabel(message.created_at))}</span></div>`
      : "";
    previousDay = day;
    const showStatus = mine && index === lastOwnIndex;
    const hasReactions = Boolean(
      reactionsByMessage && (reactionsByMessage.get(message.id) || []).length);
    return `${separator}<div class="message ${mine ? "mine" : "theirs"} ${groupClass} ${hasReactions ? "has-reactions" : ""}" data-message-id="${esc(message.id)}">
      <span class="swipe-reply-icon" aria-hidden="true">${icon("reply", "icon icon-sm")}</span>
      ${mine ? "" : `<span class="message-avatar-slot">${groupEnd ? avatarHtml(sender, "sm") : ""}</span>`}
      <div class="message-main">
        ${!mine && isGroup && groupStart ? `<div class="message-sender truncate" title="${esc(senderName)}">${esc(senderName)}</div>` : ""}
        <div class="message-bubble-wrap"><div class="message-bubble ${message.media_type ? "has-media" : ""} ${message.media_type === "audio" ? "has-voice" : ""}">${quotedMessageHtml(message, messagesById, profiles, memberRows)}${messageMediaHtml(message)}${String(message.content || "").trim() ? `<span class="message-text">${esc(String(message.content || "").trim())}</span>` : ""}</div>
          ${message.pending ? "" : `<span class="message-actions">
            <button type="button" class="message-action-btn" data-action="message-react-picker"
              data-id="${esc(message.id)}" aria-label="React to message" title="React">${icon("smile", "icon icon-sm")}</button>
            <button type="button" class="message-action-btn" data-action="message-reply"
              data-id="${esc(message.id)}" aria-label="Reply to message" title="Reply">${icon("reply", "icon icon-sm")}</button>
          </span>`}
          ${messageReactionsHtml(message, reactionsByMessage, profiles, memberRows)}
        </div>
        ${groupEnd || showStatus ? `<div class="message-meta">
          <span class="message-time">${esc(message.pending ? "Sending…" : messageClock(message.created_at))}</span>
          ${showStatus ? messageStatusHtml(message, memberRows, profiles, isGroup) : ""}
        </div>` : ""}
      </div>
    </div>`;
  }).join("");
}

function swipeReplyTriggered(dx, dy) {
  return dx >= 56 && Math.abs(dy) <= Math.max(42, dx * 0.75);
}

function findChatMessage(messageId) {
  return currentChatMessages.find((m) => m.id === messageId) || null;
}

function closeMessageReactionPicker() {
  const picker = document.getElementById("message-reaction-picker");
  if (picker) picker.remove();
}

function openMessageReactionPicker(messageId, anchorEl = null) {
  const message = findChatMessage(messageId);
  if (!message || message.pending) return;
  closeMessageReactionPicker();
  const own = (currentMessageReactions.get(messageId) || [])
    .find((row) => row.user_id === currentUser.id);
  const picker = document.createElement("div");
  picker.id = "message-reaction-picker";
  picker.className = "message-reaction-picker";
  picker.setAttribute("role", "menu");
  picker.setAttribute("aria-label", "React to message");
  picker.innerHTML = `
    ${MESSAGE_REACTIONS.map((emoji) => `
      <button type="button" class="message-reaction-choice ${own && own.reaction === emoji ? "active" : ""}"
        data-action="message-react" data-id="${esc(messageId)}" data-reaction="${esc(emoji)}"
        aria-label="React with ${esc(emoji)}" aria-pressed="${Boolean(own && own.reaction === emoji)}">${esc(emoji)}</button>`).join("")}
    <span class="message-picker-divider" aria-hidden="true"></span>
    <button type="button" class="message-picker-reply" data-action="message-reply"
      data-id="${esc(messageId)}">${icon("reply", "icon icon-sm")}<span>Reply</span></button>`;
  document.body.appendChild(picker);

  const rect = anchorEl && anchorEl.getBoundingClientRect
    ? anchorEl.getBoundingClientRect() : null;
  const width = picker.offsetWidth || 330;
  const height = picker.offsetHeight || 52;
  let left = rect ? rect.left + rect.width / 2 - width / 2 : (window.innerWidth - width) / 2;
  let top = rect ? rect.top - height - 10 : window.innerHeight / 3;
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
  if (top < 8) top = rect ? rect.bottom + 10 : 8;
  top = Math.min(top, window.innerHeight - height - 8);
  picker.style.left = `${left}px`;
  picker.style.top = `${top}px`;
  const first = picker.querySelector("button");
  if (first) first.focus({ preventScroll: true });
}

async function toggleMessageReaction(messageId, reaction) {
  if (!MESSAGE_REACTIONS.includes(reaction)) return;
  const rows = currentMessageReactions.get(messageId) || [];
  const own = rows.find((row) => row.user_id === currentUser.id);
  closeMessageReactionPicker();

  // Optimistic local update; the reload below confirms it.
  let nextRows;
  if (own && own.reaction === reaction) {
    nextRows = rows.filter((row) => row.user_id !== currentUser.id);
  } else if (own) {
    nextRows = rows.map((row) => row.user_id === currentUser.id
      ? { ...row, reaction } : row);
  } else {
    nextRows = [...rows, {
      message_id: messageId, user_id: currentUser.id, reaction,
      created_at: new Date().toISOString(),
    }];
  }
  currentMessageReactions.set(messageId, nextRows);
  rerenderChatMessages();

  try {
    if (own && own.reaction === reaction) {
      const { error } = await db.from("message_reactions").delete()
        .eq("message_id", messageId).eq("user_id", currentUser.id);
      if (error) throw error;
    } else {
      const { error } = await db.from("message_reactions").upsert(
        { message_id: messageId, user_id: currentUser.id, reaction },
        { onConflict: "message_id,user_id" });
      if (error) throw error;
    }
    messageReactionsAvailable = true;
    chatRenderSignature = "";
    await loadChatMessages(currentParams.id, currentChatIsGroup, { force: true });
  } catch (error) {
    if (isNetworkError(error)) {
      try {
        const nextReaction = (own && own.reaction === reaction) ? null : reaction;
        await queueOutboxItem("message-reaction",
          { message_id: messageId, reaction: nextReaction });
        toast("📴 Offline — reaction queued.");
        return;
      } catch (e) { /* roll back below */ }
    }
    currentMessageReactions.set(messageId, rows);
    rerenderChatMessages();
    if (isMissingChatUpgrade(error)) {
      messageReactionsAvailable = false;
      chatUpgradeToast("Message reactions");
    } else {
      toast(friendlyError(error), true);
    }
  }
}

function openMessageReactionsList(messageId) {
  const rows = currentMessageReactions.get(messageId) || [];
  if (!rows.length) return;
  openModal(`<h2>Reactions</h2>
    <div class="message-reactors">
      ${rows.map((row) => {
        const profile = currentChatProfiles.get(row.user_id);
        const name = chatDisplayName(row.user_id, currentChatProfiles, currentChatMembers);
        return `<div class="person-row">
          ${avatarHtml(profile)}
          <div class="person-info">
            <div class="name">${esc(name)}${row.user_id === currentUser.id ? " (you)" : ""}</div>
            <div class="sub">${profile ? `@${esc(profile.username)}` : ""}</div>
          </div>
          <span class="message-reactor-emoji" aria-label="Reacted with ${esc(row.reaction)}">${esc(row.reaction)}</span>
        </div>`;
      }).join("")}
    </div>
    <div class="modal-actions">
      <button type="button" class="btn" data-close-modal-button>Close</button>
    </div>`);
}

function rerenderChatMessages() {
  const box = document.getElementById("chat-messages");
  if (!box || currentView !== "chat") return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const scrollTop = box.scrollTop;
  const pending = [...box.querySelectorAll(".message.pending-message")];
  box.innerHTML = messagesHtml(currentChatMessages, currentChatProfiles,
    currentChatIsGroup, currentChatMembers, currentMessageReactions);
  pending.forEach((el) => box.appendChild(el));
  box.scrollTop = nearBottom ? box.scrollHeight : scrollTop;
}

function setReplyTo(message) {
  replyingTo = message || null;
  const bar = document.getElementById("reply-preview");
  if (!bar) return;
  if (!replyingTo) {
    bar.hidden = true;
    bar.innerHTML = "";
    return;
  }
  const name = replyingTo.sender_id === currentUser.id
    ? "yourself"
    : chatDisplayName(replyingTo.sender_id, currentChatProfiles, currentChatMembers);
  bar.hidden = false;
  bar.innerHTML = `
    <span class="reply-preview-text">
      <strong>Replying to ${esc(name)}</strong>
      <span>${esc(messageSnippet(messagePreviewText(replyingTo), 120))}</span>
    </span>
    <button type="button" class="chat-icon-btn reply-cancel" data-action="cancel-reply"
      aria-label="Cancel reply" title="Cancel reply">${icon("x", "icon icon-sm")}</button>`;
  const input = document.getElementById("chat-input");
  if (input) input.focus();
}

/* Send one chat message (text, media, or media + caption) with an
   optimistic bubble. Media uploads first, then the message row is
   inserted pointing at it; if the insert fails the uploaded file is
   removed again. Failed media sends stay in the chat with Retry /
   Remove so a flaky connection does not lose the photo or voice note. */
function appendPendingMessage(temp, replyTo) {
  const box = document.getElementById("chat-messages");
  if (!box) return null;
  const empty = box.querySelector(".empty-state");
  if (empty) empty.remove();
  const wrap = document.createElement("div");
  wrap.innerHTML = messagesHtml(
    replyTo ? [replyTo, temp] : [temp], currentChatProfiles,
    currentChatIsGroup, currentChatMembers, currentMessageReactions);
  if (replyTo && wrap.children.length > 1) {
    // Only the pending bubble is appended; the quoted original is
    // already in the list above.
    wrap.firstElementChild.remove();
  }
  const pendingEl = wrap.firstElementChild;
  if (pendingEl) {
    pendingEl.classList.add("pending-message");
    box.appendChild(pendingEl);
    box.scrollTop = box.scrollHeight;
  }
  return pendingEl;
}

function markPendingMessageFailed(tempId, error) {
  const el = document.querySelector(
    `.message[data-message-id="${CSS.escape(tempId)}"]`);
  if (!el) return;
  el.classList.add("failed-message");
  const progress = el.querySelector(".media-upload-progress");
  if (progress) progress.remove();
  const main = el.querySelector(".message-main");
  if (!main || main.querySelector(".message-failed-bar")) return;
  const bar = document.createElement("div");
  bar.className = "message-failed-bar";
  bar.innerHTML = `
    <span>${isMissingMedia(error)
      ? "Media is not set up yet."
      : "Couldn't send."}</span>
    <button type="button" class="btn btn-small" data-action="retry-media-message"
      data-id="${esc(tempId)}">${icon("refresh", "icon icon-xs")} Retry</button>
    <button type="button" class="btn btn-small btn-ghost"
      data-action="remove-pending-message" data-id="${esc(tempId)}">Remove</button>`;
  main.appendChild(bar);
}

async function sendChatMessage({
  conversationId, content = "", file = null, mediaType = null,
  duration = null, replyTo = null,
}) {
  const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const localUrl = file ? URL.createObjectURL(file) : "";
  const temp = {
    id: tempId,
    conversation_id: conversationId,
    sender_id: currentUser.id,
    content,
    reply_to_id: replyTo ? replyTo.id : null,
    media_type: mediaType,
    media_path: null,
    local_media_url: localUrl,
    media_duration_seconds: duration,
    created_at: new Date().toISOString(),
    pending: true,
  };
  if (file) {
    pendingMediaSends.set(tempId, {
      conversationId, content, file, mediaType, duration, replyTo, localUrl,
    });
  }
  const pendingEl = appendPendingMessage(temp, replyTo);

  const queueThisMessage = async () => {
    const item = await queueOutboxItem("message", {
      conversation_id: conversationId,
      sender_id: currentUser.id,
      content,
      ...(replyTo ? { reply_to_id: replyTo.id } : {}),
    }, {
      tempId,
      blob: file || null,
      fileName: file ? file.name : null,
      mediaType, duration,
    });
    temp.queued = true;
    if (pendingEl) {
      pendingEl.dataset.messageId = item.tempId;
      const statusEl = pendingEl.querySelector(".message-status");
      if (statusEl) {
        statusEl.className = "message-status status-queued";
        statusEl.innerHTML = `${icon("clock", "icon icon-xs")}<span>⏳ Pending — will send when online</span>`;
      }
      const progress = pendingEl.querySelector(".media-upload-progress");
      if (progress) progress.remove();
    }
    toast("📴 Offline — message queued. It will send when internet returns.");
    return { ok: true, queued: true, tempId };
  };
  if (isOfflineNow() || offlineSessionOnly) {
    try { return await queueThisMessage(); }
    catch (e) { /* fall through to normal failure handling */ }
  }

  let uploadedPath = "";
  try {
    const payload = {
      conversation_id: conversationId,
      sender_id: currentUser.id,
      content,
    };
    if (replyTo) payload.reply_to_id = replyTo.id;
    if (file) {
      uploadedPath =
        `${conversationId}/${currentUser.id}/${randomMediaFileName(file)}`;
      await uploadMediaFile("chat-media", uploadedPath, file);
      payload.media_path = uploadedPath;
      payload.media_type = mediaType;
      if (mediaType === "audio" && duration) {
        payload.media_duration_seconds = Math.round(duration * 10) / 10;
      }
    }
    const { error } = await db.from("messages").insert(payload);
    if (error) throw error;
  } catch (error) {
    if (uploadedPath) removeMediaObject("chat-media", uploadedPath);
    if (isNetworkError(error)) {
      try { return await queueThisMessage(); } catch (e) { /* below */ }
    }
    if (file) {
      markPendingMessageFailed(tempId, error);
      if (isMissingMedia(error)) mediaToast();
      else toast("That media could not be sent. Tap Retry to try again.", true);
      return { ok: false, error, tempId };
    }
    if (pendingEl) pendingEl.remove();
    return { ok: false, error, tempId };
  }

  pendingMediaSends.delete(tempId);
  if (localUrl) URL.revokeObjectURL(localUrl);
  if (pendingEl) pendingEl.remove();
  chatRenderSignature = "";
  await loadChatMessages(conversationId, currentChatIsGroup,
    { force: true, scrollToLatest: true });
  await db.rpc("mark_conversation_read", { conv_id: conversationId });
  refreshBadges();
  return { ok: true, tempId };
}

/* Re-show this chat's queued (offline) messages after reload/reopen. */
async function appendQueuedMessages(conversationId) {
  const api = offlineApi();
  const box = document.getElementById("chat-messages");
  if (!api || !box || !currentUser) return;
  const items = (await api.outboxList(currentUser.id))
    .filter((i) => i.kind === "message" &&
      i.payload && i.payload.conversation_id === conversationId);
  for (const item of items) {
    if (box.querySelector(`[data-message-id="${CSS.escape(item.tempId || item.id)}"]`)) continue;
    const temp = {
      id: item.tempId || item.id,
      conversation_id: conversationId,
      sender_id: currentUser.id,
      content: item.payload.content || "",
      reply_to_id: item.payload.reply_to_id || null,
      media_type: item.mediaType || null,
      media_path: null,
      local_media_url: item.blob ? URL.createObjectURL(item.blob) : "",
      media_duration_seconds: item.duration || null,
      created_at: new Date(item.createdAt).toISOString(),
      pending: true, queued: true,
    };
    const replyTo = temp.reply_to_id
      ? currentChatMessages.find((m) => m.id === temp.reply_to_id) : null;
    appendPendingMessage(temp, replyTo);
  }
  if (items.length) box.scrollTop = box.scrollHeight;
}

async function loadChatMessages(conversationId, isGroup, options = {}) {
  const [messagesResult, membersResult] = await Promise.all([
    db.from("messages").select("*").eq("conversation_id", conversationId)
      .order("created_at", { ascending: false }).limit(300),
    db.from("conversation_members").select("*").eq("conversation_id", conversationId),
  ]);
  if (messagesResult.error) throw messagesResult.error;
  const messages = [...(messagesResult.data || [])].reverse();
  const memberRows = membersResult.error ? currentChatMembers : (membersResult.data || []);
  currentChatMembers = memberRows;
  currentChatMessages = messages;

  // Message reactions for the loaded messages. Missing table (migration not
  // run yet) simply means no pills — chat itself keeps working.
  let reactionRows = [];
  if (messages.length && messageReactionsAvailable) {
    const { data, error } = await db.from("message_reactions")
      .select("*").in("message_id", messages.map((m) => m.id))
      .order("created_at", { ascending: true });
    if (error) {
      if (isMissingChatUpgrade(error)) messageReactionsAvailable = false;
    } else {
      reactionRows = data || [];
    }
  }
  const reactionsByMessage = new Map();
  reactionRows.forEach((row) => {
    if (!reactionsByMessage.has(row.message_id)) {
      reactionsByMessage.set(row.message_id, []);
    }
    reactionsByMessage.get(row.message_id).push(row);
  });
  currentMessageReactions = reactionsByMessage;

  const profiles = await fetchProfiles([
    ...messages.map((m) => m.sender_id),
    ...memberRows.map((m) => m.user_id),
    ...reactionRows.map((r) => r.user_id),
  ]);
  currentChatProfiles = profiles;

  // This device received the conversation; if the newest message is from
  // someone else and the chat is open, it has also been seen.
  markDelivered(conversationId).catch(() => {});
  const mine = memberRows.find((m) => m.user_id === currentUser.id);
  const latestOther = [...messages].reverse().find((m) => m.sender_id !== currentUser.id);
  if (latestOther && mine &&
      new Date(latestOther.created_at) > new Date(mine.last_read_at || 0)) {
    db.rpc("mark_conversation_read", { conv_id: conversationId })
      .then(() => refreshBadges()).catch(() => {});
  }

  const box = document.getElementById("chat-messages");
  if (!box || currentView !== "chat" || currentParams.id !== conversationId) return;
  const signature = JSON.stringify([
    messages.map((m) => [m.id, m.content, m.reply_to_id || "", m.media_path || "", m.media_type || ""]),
    memberRows.map((m) => [m.user_id, m.last_read_at, m.last_delivered_at || "", m.nickname || ""]),
    reactionRows.map((r) => [r.message_id, r.user_id, r.reaction]),
    currentConversation ? chatThemeKey(currentConversation) : "default",
  ]);
  if (signature === chatRenderSignature && !options.force) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const pending = box.querySelectorAll(".message.pending-message");
  box.innerHTML = messagesHtml(messages, profiles, isGroup, memberRows, reactionsByMessage);
  pending.forEach((el) => box.appendChild(el));
  chatRenderSignature = signature;
  if (options.scrollToLatest || nearBottom) box.scrollTop = box.scrollHeight;
  await appendQueuedMessages(conversationId).catch(() => {});
  rememberViewHtml(`chat:${conversationId}`, viewEl.innerHTML);
  const api = offlineApi();
  if (api) api.cacheSet(`messages:${conversationId}`, messages);
}

function chatThemePickerHtml() {
  const active = chatThemeKey(currentConversation);
  return `<div class="chat-theme-grid" role="radiogroup" aria-label="Chat theme">
    ${CHAT_THEMES.map(([key, label, sub]) => `
      <button type="button" class="chat-theme-option theme-swatch-${key} ${key === active ? "active" : ""}"
        data-action="set-chat-theme" data-theme="${key}" role="radio"
        aria-checked="${key === active}">
        <span class="chat-theme-preview" aria-hidden="true"><span></span><span></span></span>
        <span class="chat-theme-label">${esc(label)}</span>
        <span class="chat-theme-sub">${esc(sub)}</span>
        ${key === active ? `<span class="chat-theme-check">${icon("check", "icon icon-sm")}</span>` : ""}
      </button>`).join("")}
  </div>`;
}

function nicknameFieldHtml(memberId, label) {
  const row = memberRowFor(currentChatMembers, memberId);
  const profile = currentChatProfiles.get(memberId);
  const nickname = row && row.nickname ? row.nickname : "";
  return `<div class="nickname-row">
    ${avatarHtml(profile, "sm")}
    <label class="nickname-field">
      <span>${esc(label)}</span>
      <input id="nickname-${esc(memberId)}" type="text" maxlength="40"
        value="${esc(nickname)}" autocomplete="off"
        placeholder="${esc(profile ? profile.display_name : "Nickname")}">
    </label>
    <button type="button" class="btn btn-small" data-action="save-nickname"
      data-member="${esc(memberId)}">Save</button>
  </div>`;
}

function openChatSettings() {
  if (!currentConversation) return;
  const conversation = currentConversation;
  const members = currentChatMembers
    .map((row) => currentChatProfiles.get(row.user_id)).filter(Boolean);
  const others = members.filter((m) => m.id !== currentUser.id);
  const isCreator = conversation.created_by === currentUser.id;

  if (conversation.is_group) {
    openModal(`<div class="chat-settings">
      <h2>Group settings</h2>
      <div class="field">
        <label for="group-settings-name">Group name</label>
        <div class="settings-inline">
          <input id="group-settings-name" type="text" maxlength="80"
            value="${esc(conversation.name || "")}">
          <button type="button" class="btn btn-primary btn-small"
            data-action="save-group-name">Save</button>
        </div>
      </div>
      <h3>Chat theme</h3>
      <p class="post-meta">Everyone in this chat sees the theme.</p>
      ${chatThemePickerHtml()}
      <h3>Members (${members.length})</h3>
      <div class="chat-settings-members">
        ${members.map((member) => `
          <div class="chat-settings-member">
            ${nicknameFieldHtml(member.id,
              `${member.display_name}${member.id === currentUser.id ? " (you)" : ""}${member.id === conversation.created_by ? " · Creator" : ""}`)}
            ${isCreator && member.id !== currentUser.id ? `
              <button type="button" class="btn btn-small btn-ghost chat-remove-member"
                data-action="remove-group-member" data-member="${esc(member.id)}"
                data-name="${esc(chatDisplayName(member.id, currentChatProfiles, currentChatMembers))}">
                ${icon("userMinus", "icon icon-sm")} Remove</button>` : ""}
          </div>`).join("")}
      </div>
      <p class="post-meta">Any member can set nicknames. Only the group creator can remove people.</p>
      <div class="modal-actions chat-settings-actions">
        <button type="button" class="btn" data-action="open-add-member"
          data-id="${esc(conversation.id)}"
          data-members="${esc(members.map((m) => m.id).join(","))}">
          ${icon("userPlus", "icon icon-sm")} Add people</button>
        <button type="button" class="btn btn-danger" data-action="leave-conversation"
          data-id="${esc(conversation.id)}" data-group="1">
          ${icon("logout", "icon icon-sm")} Leave group</button>
        <button type="button" class="btn btn-primary" data-close-modal-button>Done</button>
      </div>
    </div>`);
    return;
  }

  const other = others[0];
  openModal(`<div class="chat-settings">
    <h2>Chat settings</h2>
    ${other ? `<div class="person-row">
      ${avatarHtml(other)}
      <div class="person-info">
        <div class="name">${esc(chatDisplayName(other.id, currentChatProfiles, currentChatMembers))}</div>
        <div class="sub">${esc(other.display_name)} · @${esc(other.username)}</div>
      </div>
      <button type="button" class="btn btn-small" data-action="open-profile"
        data-id="${esc(other.id)}" data-username="${esc(other.username)}">Profile</button>
    </div>` : ""}
    <h3>Nicknames</h3>
    <p class="post-meta">Nicknames show only in this chat, for both of you.</p>
    ${other ? nicknameFieldHtml(other.id, `Nickname for ${other.display_name}`) : ""}
    ${nicknameFieldHtml(currentUser.id, "Your nickname")}
    <h3>Chat theme</h3>
    <p class="post-meta">Both of you see the theme.</p>
    ${chatThemePickerHtml()}
    <div class="modal-actions chat-settings-actions">
      <button type="button" class="btn btn-danger" data-action="leave-conversation"
        data-id="${esc(conversation.id)}" data-group="">
        ${icon("logout", "icon icon-sm")} Leave chat</button>
      <button type="button" class="btn btn-primary" data-close-modal-button>Done</button>
    </div>
  </div>`);
}

async function refreshOpenChat() {
  if (currentView !== "chat" || !currentParams.id) return;
  const { data } = await db.from("conversations")
    .select("*").eq("id", currentParams.id).maybeSingle();
  if (data) currentConversation = data;
  chatRenderSignature = "";
  await navigate("chat", { id: currentParams.id });
}

async function renderChat(params = {}) {
  const token = renderToken;
  const conversationId = params.id;
  chatRenderSignature = "";
  replyingTo = null;
  stopVoiceRecording({ discard: true });
  if (chatMedia) setChatMedia(null);
  closeMessageReactionPicker();
  // Re-opening / refreshing the same chat: keep the painted shell and
  // messages on screen while fresh data loads underneath (no flash).
  const existingForm = document.getElementById("chat-form");
  const sameChatPainted = existingForm &&
    existingForm.dataset.conversation === conversationId &&
    document.getElementById("chat-messages");
  const preservedMessagesHtml = sameChatPainted
    ? document.getElementById("chat-messages").innerHTML : "";
  const preservedScrollTop = sameChatPainted
    ? document.getElementById("chat-messages").scrollTop : 0;
  if (!sameChatPainted) {
    const cachedChat = cachedViewHtml(`chat:${conversationId}`);
    if (cachedChat) paintViewHtml(cachedChat);
    else paintViewHtml(`${pageHeadHtml("Inbox", "Private chats and group adda.")}
    <div class="inbox-layout chat-layout">
      ${currentConversations.length
        ? inboxPanelHtml(currentConversations, conversationId)
        : `<section class="card inbox-list inbox-panel" aria-label="Conversations">
             <div role="status" aria-label="Loading your chats">${skeletonRowsHtml(6)}</div>
           </section>`}
      <section class="card chat-card" aria-label="Chat">
        <div class="chat-messages" role="status" aria-label="Opening chat">${skeletonRowsHtml(5)}</div>
      </section>
    </div>`);
  }

  const [conversationResult, conversations] = await Promise.all([
    db.from("conversations").select("*").eq("id", conversationId).maybeSingle(),
    loadConversations().catch(() => []),
  ]);
  const { data: conversation, error } = conversationResult;
  if (error) throw error;
  if (!conversation) {
    viewEl.innerHTML = `${pageHeadHtml("Inbox", "Private chats and group adda.")}
      ${emptyHtml("lock", "This chat is not available to you.", "Chat unavailable")}
      <p><a class="btn" href="#/inbox" data-nav="inbox">${icon("back", "icon icon-sm")} Back to Inbox</a></p>`;
    return;
  }

  const { data: memberRows, error: memberError } = await db
    .from("conversation_members").select("*").eq("conversation_id", conversationId);
  if (memberError) throw memberError;
  currentChatMembers = memberRows || [];
  const memberIds = currentChatMembers.map((m) => m.user_id);
  const profiles = await fetchProfiles(memberIds);
  currentChatProfiles = profiles;
  const members = memberIds.map((id) => profiles.get(id)).filter(Boolean);
  const others = members.filter((m) => m.id !== currentUser.id);
  currentConversation = conversation;
  const title = conversation.is_group
    ? (conversation.name || "Group chat")
    : (others[0]
      ? chatDisplayName(others[0].id, profiles, currentChatMembers)
      : "Former member");
  const memberNames = members.map((m) =>
    chatDisplayName(m.id, profiles, currentChatMembers));

  if (token !== renderToken || currentView !== "chat") return;
  currentConversations = conversations;
  currentChatIsGroup = conversation.is_group;
  document.title = `${title} · Inbox · Mamar Tong`;
  viewEl.innerHTML = `${pageHeadHtml("Inbox", "Private chats and group adda.")}
    <div class="inbox-layout chat-layout">
      ${inboxPanelHtml(conversations, conversation.id)}
      <section class="card chat-card" data-theme="${chatThemeKey(conversation)}"
          aria-label="Chat with ${esc(title)}">
        <div class="chat-head">
          <a class="chat-icon-btn chat-back" href="#/inbox" data-nav="inbox"
            aria-label="Back to Inbox" title="Back to Inbox">${icon("back")}</a>
          <button type="button" class="chat-head-main" data-action="open-chat-settings"
              aria-label="Open ${conversation.is_group ? "group" : "chat"} settings"
              title="${conversation.is_group ? "Group settings" : "Chat settings"}">
            ${conversation.is_group
              ? groupAvatarWithPresenceHtml(others.map((m) => m.id))
              : avatarWithPresenceHtml(others[0])}
            <span class="chat-title-wrap">
              <span class="chat-title truncate" title="${esc(title)}">${esc(title)}</span>
              ${conversation.is_group
                ? `<span class="chat-members truncate" title="${esc(memberNames.join(", "))}"
                    data-presence-group="${esc(others.map((m) => m.id).join(","))}"
                    data-presence-members="${members.length} members"
                    data-presence-fallback="${esc(`${members.length} members · ${memberNames.map((n) => n.split(" ")[0]).join(", ")}`)}">${members.length} members · ${esc(memberNames.map((n) => n.split(" ")[0]).join(", "))}</span>`
                : `<span class="chat-members truncate"${others[0] ? `
                    data-presence-text="${esc(others[0].id)}"
                    data-presence-fallback="@${esc(others[0].username)}"` : ""}>${others[0] ? `@${esc(others[0].username)}` : "Private chat"}</span>`}
            </span>
          </button>
          <div class="chat-head-actions">
            <button type="button" class="chat-icon-btn" data-action="open-chat-settings"
              aria-label="Open ${conversation.is_group ? "group" : "chat"} settings"
              title="${conversation.is_group ? "Group settings" : "Chat settings"}">${icon("settings")}</button>
            <button type="button" class="chat-icon-btn chat-leave" data-action="leave-conversation"
              data-id="${esc(conversation.id)}" data-group="${conversation.is_group ? "1" : ""}"
              aria-label="${conversation.is_group ? "Leave group" : "Leave chat"}"
              title="${conversation.is_group ? "Leave group" : "Leave chat"}">${icon("logout")}</button>
          </div>
        </div>
        <div class="chat-messages" id="chat-messages">${preservedMessagesHtml || skeletonRowsHtml(5)}</div>
        <div class="reply-preview" id="reply-preview" hidden></div>
        <div class="chat-media-preview" id="chat-media-preview" hidden></div>
        <div class="voice-record-bar" id="voice-record-bar" hidden></div>
        <form class="chat-form" id="chat-form" data-conversation="${esc(conversation.id)}">
          <button type="button" class="chat-icon-btn chat-attach-btn" data-action="chat-media-attach"
            aria-label="Send a photo, video, or audio file" title="Photo / video / audio">${icon("image")}</button>
          <input id="chat-media-input" type="file" class="visually-hidden"
            accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm,video/quicktime,audio/*"
            aria-label="Choose a photo, video, or audio file">
          <label class="visually-hidden" for="chat-input">Write a message</label>
          <textarea id="chat-input" class="auto-grow" rows="1" data-max-height="160"
            maxlength="4000" autocomplete="off"
            placeholder="Message…" enterkeyhint="send"></textarea>
          <button type="button" class="chat-icon-btn chat-mic-btn" data-action="voice-record-start"
            aria-label="Record a voice message" title="Voice message">${icon("mic")}</button>
          <button type="submit" class="chat-send" id="chat-send" disabled
            aria-label="Send message" title="Send">${icon("send")}</button>
        </form>
      </section>
    </div>`;

  initAutoGrow(viewEl);
  if (preservedMessagesHtml) {
    const box = document.getElementById("chat-messages");
    if (box) box.scrollTop = preservedScrollTop;
  }
  const input = document.getElementById("chat-input");
  if (input && window.matchMedia("(min-width: 821px)").matches) input.focus();
  await loadChatMessages(conversation.id, conversation.is_group, { force: true, scrollToLatest: true });
  markDelivered(conversation.id).catch(() => {});
  await db.rpc("mark_conversation_read", { conv_id: conversation.id });
  refreshBadges();

  clearInterval(chatPollTimer);
  chatPollTimer = setInterval(() => {
    if (currentView === "chat" && currentParams.id === conversation.id) {
      loadChatMessages(conversation.id, conversation.is_group).catch(() => {});
    }
  }, 5000);
}

/* ---------------- Views: Admin dashboard ----------------
   Owner-only page (#/admin). The menu entry is hidden for non-admins,
   but that is only cosmetics: every number here comes from admin_* RPC
   functions that check profiles.is_admin in the database first, so a
   normal member calling them directly gets "Admins only" and no data.
   No emails are ever shown. */

let adminTab = "overview";        // overview | users | reports | game | liar | tycoon
let adminReportFilter = "open";   // open | resolved | dismissed | all
let adminData = null;             // { overview, users, reports, game }
let adminLoading = false;
let adminUpdatedAt = null;        // Date of last successful load
let adminUserQuery = "";          // users tab search text
let adminUserSort = "newest";     // newest | posts | messages | friends

function isCurrentUserAdmin() {
  return Boolean(currentProfile && currentProfile.is_admin === true);
}

function adminNumber(value) {
  return Number(value || 0).toLocaleString();
}

function adminDate(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleDateString(undefined, {
    day: "numeric", month: "short", year: "numeric",
  });
}

async function loadAdminData() {
  // Reports are loaded once with "all" (newest 100) so the filter chips
  // can show real counts and switching filters is instant. The RPC and
  // its admin check are unchanged.
  const [overview, users, reports, game, liar, tycoon] = await Promise.all([
    db.rpc("admin_overview"),
    db.rpc("admin_list_users"),
    db.rpc("admin_list_reports", { status_filter: "all" }),
    db.rpc("admin_game_overview"),
    db.rpc("admin_liar_overview"),
    db.rpc("admin_game_stats", { p_game: "cha-wala-tycoon" }),
  ]);
  if (overview.error) throw overview.error;
  if (users.error) throw users.error;
  if (reports.error) throw reports.error;
  // Game dashboard is newer than the rest: if its migration has not run
  // yet, the tab shows a setup note instead of breaking the dashboard.
  adminData = {
    overview: overview.data || {},
    users: users.data || [],
    reports: reports.data || [],
    game: game.error ? null : (game.data || {}),
    gameError: game.error ? friendlyError(game.error) : "",
    liar: liar.error ? null : (liar.data || {}),
    liarError: liar.error ? friendlyError(liar.error) : "",
    tycoon: tycoon.error ? null : (tycoon.data || {}),
    tycoonError: tycoon.error ? friendlyError(tycoon.error) : "",
  };
  adminUpdatedAt = new Date();
  return adminData;
}

function adminHeadHtml() {
  const updated = adminUpdatedAt
    ? `Updated ${adminUpdatedAt.toLocaleTimeString(undefined, {
        hour: "numeric", minute: "2-digit",
      })}`
    : "Loading the latest numbers…";
  return `<div class="admin-head">
    <span class="admin-head-icon" aria-hidden="true">${icon("shield")}</span>
    <div class="admin-head-text">
      <h1>Admin dashboard</h1>
      <p>Accounts, posts, messages, reports and the game — only admins can see this.</p>
      <p class="admin-head-updated">${icon("clock", "icon icon-xs")} ${esc(updated)}</p>
    </div>
    <button type="button" class="btn btn-small admin-refresh-btn"
      data-action="admin-refresh" ${adminLoading ? "disabled" : ""}>
      ${icon("refresh", "icon icon-sm")} Refresh</button>
  </div>`;
}

function adminTabsHtml() {
  const o = adminData.overview;
  const openReports = Number(o.reports_open || 0);
  const tabs = [
    ["overview", "Overview", "chart", ""],
    ["users", "Users", "users",
      `<span class="admin-tab-count">${adminNumber(o.total_users)}</span>`],
    ["reports", "Reports", "flag",
      openReports
        ? `<span class="admin-tab-badge" aria-label="${adminNumber(openReports)} open">${adminNumber(openReports)}</span>`
        : ""],
    ["game", "Cha Catcher", "gamepad",
      adminData.game
        ? `<span class="admin-tab-count">${adminNumber(adminData.game.total_scores)}</span>`
        : ""],
    ["liar", "Find the Liar", "flag",
      adminData.liar
        ? `<span class="admin-tab-count">${adminNumber(adminData.liar.active_rooms)}</span>`
        : ""],
    ["tycoon", "চা-ওয়ালা টাইকুন", "gamepad",
      adminData.tycoon
        ? `<span class="admin-tab-count">${adminNumber(adminData.tycoon.active_now)} playing</span>`
        : ""],
  ].map(([key, label, iconName, badge]) => `
    <button type="button" class="admin-tab ${adminTab === key ? "active" : ""}"
      data-action="admin-tab" data-tab="${key}"
      aria-pressed="${adminTab === key}">${icon(iconName, "icon icon-sm")}
      <span>${label}</span>${badge}</button>`).join("");
  return `<div class="admin-tabs" role="group" aria-label="Admin sections">${tabs}</div>`;
}

function adminSectionHeadHtml(iconName, title, sub = "") {
  return `<div class="admin-section-head">
    <h2>${icon(iconName, "icon icon-sm")} ${esc(title)}</h2>
    ${sub ? `<p>${esc(sub)}</p>` : ""}
  </div>`;
}

function adminStatCard(iconName, label, value, sub = "", tone = "") {
  return `<section class="card admin-stat ${tone}">
    <span class="admin-stat-icon" aria-hidden="true">${icon(iconName)}</span>
    <span class="admin-stat-text">
      <span class="admin-stat-value">${esc(typeof value === "string" ? value : adminNumber(value))}</span>
      <span class="admin-stat-label">${esc(label)}</span>
      ${sub ? `<span class="admin-stat-sub">${esc(sub)}</span>` : ""}
    </span>
  </section>`;
}

function adminSignupsChartHtml(days) {
  const rows = Array.isArray(days) ? days : [];
  if (!rows.length) return `<p class="post-meta">No signup data yet.</p>`;
  const max = Math.max(1, ...rows.map((d) => Number(d.count || 0)));
  const bars = rows.map((d, index) => {
    const count = Number(d.count || 0);
    const height = Math.max(4, Math.round((count / max) * 100));
    const date = new Date(`${d.date}T00:00:00`);
    const label = date.toLocaleDateString(undefined, {
      day: "numeric", month: "short",
    });
    const isToday = index === rows.length - 1;
    return `<div class="admin-bar-col ${isToday ? "is-today" : ""}"
        title="${esc(label)}${isToday ? " (today)" : ""}: ${count} new ${count === 1 ? "account" : "accounts"}">
      <span class="admin-bar-value">${count || ""}</span>
      <span class="admin-bar-track"><span class="admin-bar" style="height:${height}%"></span></span>
      <span class="admin-bar-label">${isToday ? "Today" : esc(String(date.getDate()))}</span>
    </div>`;
  }).join("");
  return `<div class="admin-chart-wrap">
    <div class="admin-chart-axis" aria-hidden="true"><span>${adminNumber(max)}</span><span>0</span></div>
    <div class="admin-chart" role="img"
      aria-label="Accounts created per day, last 14 days. Busiest day: ${adminNumber(max)}.">${bars}</div>
  </div>`;
}

function adminPersonLine(person, subHtml, rank = 0) {
  const profile = {
    display_name: person.display_name || person.author_display_name || "Former member",
    avatar_color: person.avatar_color || person.author_avatar_color,
    avatar_path: person.avatar_path || person.author_avatar_path || null,
    avatar_preset: person.avatar_preset || person.author_avatar_preset || null,
  };
  const username = person.username || person.author_username || "";
  return `<div class="admin-row">
    ${rank ? `<span class="admin-rank admin-rank-${Math.min(rank, 4)}" aria-label="Rank ${rank}">${rank}</span>` : ""}
    ${avatarHtml(profile)}
    <div class="admin-row-info">
      <button type="button" class="post-author truncate"
        title="${esc(profile.display_name)}" data-action="open-profile"
        data-username="${esc(username)}">${esc(profile.display_name)}</button>
      <div class="sub truncate">@${esc(username)}${subHtml ? ` · ${subHtml}` : ""}</div>
    </div>
    ${person.is_admin ? `<span class="admin-badge">${icon("shield", "icon icon-xs")} Admin</span>` : ""}
  </div>`;
}

function adminOverviewHtml(o) {
  const conversations = Number(o.conversations_private || 0) +
    Number(o.conversations_group || 0);
  const signups14 = (o.signups_by_day || [])
    .reduce((sum, d) => sum + Number(d.count || 0), 0);
  const recentAccounts = (o.recent_accounts || []).map((person) =>
    adminPersonLine(person, `joined ${esc(adminDate(person.created_at))}`)).join("");
  const recentPosts = (o.recent_posts || []).map((post) => `
    <div class="admin-row">
      ${avatarHtml({
        display_name: post.author_display_name,
        avatar_color: post.author_avatar_color,
        avatar_path: post.author_avatar_path || null,
        avatar_preset: post.author_avatar_preset || null,
      })}
      <div class="admin-row-info">
        <a class="post-author truncate" href="#/post/${esc(post.id)}"
          title="Open post">${esc(post.snippet || "(photo, video, or shared post)")}</a>
        <div class="sub truncate">${esc(post.author_display_name || "")}
          @${esc(post.author_username || "unknown")} ·
          ${esc(timeAgo(post.created_at))} ·
          ${post.visibility === "friends" ? "Friends only" : "Everyone"}</div>
      </div>
    </div>`).join("");
  const topPosters = (o.top_posters || []).map((person, index) =>
    adminPersonLine(person,
      `${adminNumber(person.post_count)} ${Number(person.post_count) === 1 ? "post" : "posts"}`,
      index + 1)).join("");
  const activity = [
    ["comment", "Comments", o.total_comments],
    ["heart", "Reactions", o.total_reactions],
    ["users", "Friendships", o.friendships_accepted],
    ["userPlus", "Pending requests", o.friendships_pending],
  ].map(([iconName, label, value]) => `
    <div class="admin-activity-tile">
      <span class="admin-activity-icon" aria-hidden="true">${icon(iconName, "icon icon-sm")}</span>
      <strong>${adminNumber(value)}</strong>
      <span>${esc(label)}</span>
    </div>`).join("");

  return `
    ${adminSectionHeadHtml("chart", "At a glance", "The whole adda, in numbers.")}
    <div class="admin-stats">
      ${adminStatCard("users", "Total users", o.total_users,
        `+${adminNumber(o.users_last_7_days)} new in 7 days`)}
      ${adminStatCard("userPlus", "Accounts today", o.users_today,
        `${adminNumber(signups14)} in the last 14 days`, "tone-amber")}
      ${adminStatCard("home", "Posts", o.total_posts,
        `+${adminNumber(o.posts_today)} today`)}
      ${adminStatCard("message", "Messages", o.total_messages,
        `+${adminNumber(o.messages_today)} today`, "tone-amber")}
      ${adminStatCard("flag", "Open reports", o.reports_open,
        `${adminNumber(o.reports_total)} total`,
        Number(o.reports_open) ? "tone-alert" : "")}
      ${adminStatCard("inbox", "Conversations", conversations,
        `${adminNumber(o.conversations_private)} private · ${adminNumber(o.conversations_group)} group`)}
    </div>

    <section class="card admin-panel">
      ${adminSectionHeadHtml("userPlus", "Growth",
        `Accounts created per day — ${adminNumber(signups14)} in the last 14 days.`)}
      ${adminSignupsChartHtml(o.signups_by_day)}
    </section>

    <section class="card admin-panel">
      ${adminSectionHeadHtml("heart", "Activity", "How much adda is happening.")}
      <div class="admin-activity">${activity}</div>
    </section>

    <div class="admin-columns">
      <section class="card admin-panel">
        ${adminSectionHeadHtml("users", "Recent accounts", "Newest members first.")}
        ${recentAccounts || `<p class="post-meta">No accounts yet.</p>`}
      </section>
      <section class="card admin-panel">
        ${adminSectionHeadHtml("home", "Recent posts", "Latest from the feed.")}
        ${recentPosts || `<p class="post-meta">No posts yet.</p>`}
      </section>
    </div>

    <section class="card admin-panel">
      ${adminSectionHeadHtml("chart", "Top posters", "Most posts so far.")}
      ${topPosters || `<p class="post-meta">No posts yet.</p>`}
    </section>`;
}

function adminFilteredUsers(users) {
  const query = adminUserQuery.trim().toLowerCase().replace(/^@/, "");
  const filtered = query
    ? users.filter((user) =>
        String(user.display_name || "").toLowerCase().includes(query) ||
        String(user.username || "").toLowerCase().includes(query))
    : [...users];
  const byCount = (key) => (a, b) => Number(b[key] || 0) - Number(a[key] || 0);
  if (adminUserSort === "posts") filtered.sort(byCount("post_count"));
  else if (adminUserSort === "messages") filtered.sort(byCount("message_count"));
  else if (adminUserSort === "friends") filtered.sort(byCount("friend_count"));
  else filtered.sort((a, b) =>
    new Date(b.created_at || 0) - new Date(a.created_at || 0));
  return filtered;
}

function adminUserRowsHtml(users) {
  const rows = adminFilteredUsers(users);
  if (!rows.length) {
    return `<div class="empty-state admin-empty">
      <span class="empty-icon" aria-hidden="true">${icon("search", "icon icon-lg")}</span>
      <h2>No matches</h2>
      <p>Nobody matches “${esc(adminUserQuery.trim())}”. Try another name or username.</p>
    </div>`;
  }
  return rows.map((user) => `
    <div class="admin-user-row">
      <div class="admin-user-who">
        ${avatarHtml(user)}
        <div class="admin-row-info">
          <button type="button" class="post-author truncate"
            title="${esc(user.display_name)}" data-action="open-profile"
            data-username="${esc(user.username)}">${esc(user.display_name)}</button>
          <div class="sub truncate">@${esc(user.username)}</div>
        </div>
        ${user.is_admin ? `<span class="admin-badge">${icon("shield", "icon icon-xs")} Admin</span>` : ""}
      </div>
      <div class="admin-user-meta">
        <span class="admin-meta-chip">${icon("clock", "icon icon-xs")} Joined ${esc(adminDate(user.created_at))}</span>
        <span class="admin-meta-chip">${icon("home", "icon icon-xs")} <strong>${adminNumber(user.post_count)}</strong> posts</span>
        <span class="admin-meta-chip">${icon("message", "icon icon-xs")} <strong>${adminNumber(user.message_count)}</strong> messages</span>
        <span class="admin-meta-chip">${icon("users", "icon icon-xs")} <strong>${adminNumber(user.friend_count)}</strong> friends</span>
      </div>
    </div>`).join("");
}

function adminUsersHtml(users) {
  const total = Number(adminData.overview.total_users || users.length);
  const shown = adminFilteredUsers(users).length;
  const truncated = users.length >= 200 && total > users.length;
  const sortOptions = [
    ["newest", "Newest first"],
    ["posts", "Most posts"],
    ["messages", "Most messages"],
    ["friends", "Most friends"],
  ].map(([key, label]) =>
    `<option value="${key}" ${adminUserSort === key ? "selected" : ""}>${label}</option>`).join("");
  return `<section class="card admin-panel">
    ${adminSectionHeadHtml("users", `Users (${adminNumber(total)})`,
      "Emails are never shown here.")}
    <div class="admin-toolbar">
      <label class="admin-search">
        <span class="visually-hidden">Search users by name or username</span>
        ${icon("search", "icon icon-sm")}
        <input type="search" id="admin-user-search" autocomplete="off"
          placeholder="Search name or @username"
          value="${esc(adminUserQuery)}">
      </label>
      <label class="admin-sort">
        <span class="visually-hidden">Sort users</span>
        <select id="admin-user-sort">${sortOptions}</select>
      </label>
    </div>
    <p class="post-meta admin-panel-sub" id="admin-users-summary">
      Showing ${adminNumber(shown)} of ${adminNumber(users.length)} loaded users${truncated
        ? ` — list capped at the newest 200 of ${adminNumber(total)} accounts`
        : ""}.</p>
    <div id="admin-users-list">${users.length
      ? adminUserRowsHtml(users)
      : `<div class="empty-state admin-empty">
          <span class="empty-icon" aria-hidden="true">${icon("users", "icon icon-lg")}</span>
          <h2>No users</h2><p>Nobody has joined yet.</p>
        </div>`}</div>
  </section>`;
}

function adminReportsHtml(reports) {
  const counts = { open: 0, resolved: 0, dismissed: 0, all: reports.length };
  reports.forEach((report) => {
    if (counts[report.status] !== undefined) counts[report.status] += 1;
  });
  const filterTabs = [
    ["open", "Open"], ["resolved", "Resolved"],
    ["dismissed", "Dismissed"], ["all", "All"],
  ].map(([key, label]) => `
    <button type="button" class="admin-filter-chip ${adminReportFilter === key ? "active" : ""}"
      data-action="admin-report-filter" data-filter="${key}"
      aria-pressed="${adminReportFilter === key}">${label}
      <span class="admin-filter-count">${adminNumber(counts[key])}</span></button>`).join("");

  const visible = adminReportFilter === "all"
    ? reports
    : reports.filter((report) => report.status === adminReportFilter);

  const rows = visible.map((report) => {
    const reasonKey = String(report.reason || "Other").toLowerCase()
      .replace(/[^a-z]+/g, "-");
    const targetLabel = report.reported_post_id
      ? `a post by @${report.post_author_username || report.reported_username || "unknown"}`
      : `@${report.reported_username || "unknown"}`;
    const actions = report.status === "open"
      ? `<button type="button" class="btn btn-small btn-primary"
           data-action="admin-report-status" data-id="${esc(report.id)}"
           data-status="resolved">${icon("check", "icon icon-sm")} Resolve</button>
         <button type="button" class="btn btn-small btn-ghost"
           data-action="admin-report-status" data-id="${esc(report.id)}"
           data-status="dismissed">Dismiss</button>`
      : `<button type="button" class="btn btn-small btn-ghost"
           data-action="admin-report-status" data-id="${esc(report.id)}"
           data-status="open">${icon("refresh", "icon icon-sm")} Reopen</button>`;
    return `<article class="admin-report admin-report-${esc(report.status)}">
      <div class="admin-report-head">
        <span class="admin-reason-chip admin-reason-${esc(reasonKey)}">${icon("flag", "icon icon-xs")} ${esc(report.reason || "Other")}</span>
        <span class="admin-status admin-status-${esc(report.status)}">${esc(report.status)}</span>
        <span class="post-meta admin-report-time">${esc(timeAgo(report.created_at))} · ${esc(adminDate(report.created_at))}</span>
      </div>
      <div class="admin-report-who">
        ${avatarHtml({
          display_name: report.reporter_display_name,
          avatar_color: report.reporter_avatar_color,
          avatar_path: report.reporter_avatar_path || null,
          avatar_preset: report.reporter_avatar_preset || null,
        }, "sm")}
        <span class="admin-report-who-text">
          <button type="button" class="admin-inline-link" data-action="open-profile"
            data-username="${esc(report.reporter_username || "")}">@${esc(report.reporter_username || "unknown")}</button>
          reported ${esc(targetLabel)}
        </span>
      </div>
      ${report.post_snippet
        ? `<blockquote class="admin-report-snippet">${esc(report.post_snippet)}</blockquote>`
        : ""}
      <div class="admin-report-actions">
        ${report.reported_post_id
          ? `<a class="btn btn-small" href="#/post/${esc(report.reported_post_id)}">View post</a>`
          : ""}
        ${report.reported_username
          ? `<button type="button" class="btn btn-small" data-action="open-profile"
               data-username="${esc(report.reported_username)}">View user</button>`
          : ""}
        <span class="spacer"></span>${actions}
      </div>
    </article>`;
  }).join("");

  const emptyText = {
    open: ["No open reports", "All clear — nothing waiting for you."],
    resolved: ["No resolved reports", "Reports you resolve will show up here."],
    dismissed: ["No dismissed reports", "Reports you dismiss will show up here."],
    all: ["No reports yet", "When members report a post or person, it will show up here."],
  }[adminReportFilter] || ["No reports", ""];

  return `<section class="card admin-panel">
    ${adminSectionHeadHtml("flag", "Reports",
      "Members report posts or people; only you can see this queue.")}
    <div class="admin-filter-chips" role="group"
      aria-label="Filter reports">${filterTabs}</div>
    ${reports.length >= 100
      ? `<p class="post-meta admin-panel-sub">Showing the newest 100 reports.</p>`
      : ""}
    ${rows || `<div class="empty-state admin-empty">
        <span class="empty-icon" aria-hidden="true">${icon("check", "icon icon-lg")}</span>
        <h2>${esc(emptyText[0])}</h2>
        <p>${esc(emptyText[1])}</p>
      </div>`}
  </section>`;
}


function adminGameScoreRow(row, rank = 0) {
  const medals = ["🥇", "🥈", "🥉"];
  return `<div class="admin-row">
    ${rank ? `<span class="admin-rank admin-rank-${Math.min(rank, 4)}"
        aria-label="Rank ${rank}">${medals[rank - 1] || rank}</span>` : ""}
    <div class="admin-row-info">
      <strong class="truncate">${esc(row.player_name || "Player")}</strong>
      <div class="sub truncate">${esc(adminNumber(row.score))} pts ·
        ${esc(row.difficulty || "normal")} · Level ${esc(adminNumber(row.level || 1))} ·
        caught ${esc(adminNumber(row.caught || 0))} ·
        ${esc(timeAgo(row.created_at))} · ${esc(adminDate(row.created_at))}</div>
    </div>
    <button type="button" class="btn btn-small btn-ghost admin-game-delete"
      data-action="admin-game-delete" data-id="${esc(row.id)}"
      data-name="${esc(row.player_name || "Player")}"
      data-score="${esc(row.score)}"
      aria-label="Delete this score">${icon("trash", "icon icon-sm")}</button>
  </div>`;
}

function adminGameHtml(game) {
  if (!game) {
    return `<section class="card admin-panel">
      ${adminSectionHeadHtml("gamepad", "Cha Catcher",
        "The game dashboard backend is not set up yet.")}
      <p class="post-meta">${esc(adminData.gameError || "Run the latest Supabase migration, then refresh.")}</p>
    </section>`;
  }
  const difficultyTiles = (game.by_difficulty || []).map((d) => `
    <div class="admin-activity-tile">
      <span class="admin-activity-icon" aria-hidden="true">${icon("gamepad", "icon icon-sm")}</span>
      <strong>${adminNumber(d.count)}</strong>
      <span>${esc(d.difficulty)} · best ${adminNumber(d.best)}</span>
    </div>`).join("");
  const top = (game.top_scores || []).map((row, i) => adminGameScoreRow(row, i + 1)).join("");
  const recent = (game.recent_scores || []).map((row) => adminGameScoreRow(row)).join("");
  const empty = (title, sub) => `<div class="empty-state admin-empty">
      <span class="empty-icon" aria-hidden="true">${icon("gamepad", "icon icon-lg")}</span>
      <h2>${esc(title)}</h2><p>${esc(sub)}</p></div>`;
  return `
    ${adminSectionHeadHtml("gamepad", "Cha Catcher",
      "Leaderboard scores, players and moderation for the game.")}
    <div class="admin-stats">
      ${adminStatCard("gamepad", "Scores submitted", game.total_scores,
        `+${adminNumber(game.scores_today)} today`)}
      ${adminStatCard("users", "Players", game.players,
        `${adminNumber(game.scores_last_7_days)} scores in 7 days`, "tone-amber")}
      ${adminStatCard("chart", "Best score", game.best_score,
        game.best_player ? `by ${game.best_player}` : "no scores yet")}
      ${adminStatCard("heart", "Average score", game.average_score,
        "across all submitted games", "tone-amber")}
    </div>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("chart", "Scores by difficulty", "Games submitted on each level.")}
      <div class="admin-activity">${difficultyTiles}</div>
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("chart", "Scores, last 14 days", "Submitted games per day.")}
      ${adminSignupsChartHtml(game.scores_by_day)}
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("gamepad", "All-time Top 10", "The public leaderboard, exactly as players see it.")}
      ${top || empty("No scores yet", "The first submitted score will appear here.")}
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("clock", "Recent scores", "Newest 20 submissions. Delete removes a score from the leaderboard.")}
      ${recent || empty("No scores yet", "Recent submissions will appear here.")}
    </section>
    <p class="post-meta" style="margin-top:14px">
      <a class="btn btn-small" href="https://mamar-cha-catcher.vercel.app"
        target="_blank" rel="noopener">${icon("gamepad", "icon icon-sm")} Open Cha Catcher</a>
    </p>`;
}


function adminLiarHtml(liar) {
  if (!liar) {
    return `<section class="card admin-panel">
      ${adminSectionHeadHtml("flag", "Find the Liar",
        "The game dashboard backend is not set up yet.")}
      <p class="post-meta">${esc(adminData.liarError || "Run the latest Supabase migration, then refresh.")}</p>
    </section>`;
  }
  const phaseLabels = { lobby: "Lobby", clue: "Clue time", vote: "Voting", reveal: "Reveal" };
  const phaseTiles = (liar.rooms_by_phase || []).map((d) => `
    <div class="admin-activity-tile">
      <span class="admin-activity-icon" aria-hidden="true">${icon("flag", "icon icon-sm")}</span>
      <strong>${adminNumber(d.count)}</strong>
      <span>${esc(phaseLabels[d.phase] || d.phase)}</span>
    </div>`).join("");
  const rooms = (liar.recent_rooms || []).map((room) => `
    <div class="admin-row">
      <div class="admin-row-info">
        <strong class="truncate">Room ${esc(room.code)} · ${esc(phaseLabels[room.phase] || room.phase)}</strong>
        <div class="sub truncate">${adminNumber(room.players)} players ·
          round ${adminNumber(room.round)} · ${esc(timeAgo(room.created_at))}</div>
        <div class="sub truncate">${esc(room.player_names || "")}</div>
      </div>
      <button type="button" class="btn btn-small btn-ghost admin-game-delete"
        data-action="admin-liar-delete" data-id="${esc(room.code)}"
        aria-label="Delete this room">${icon("trash", "icon icon-sm")}</button>
    </div>`).join("");
  const top = (liar.top_players || []).map((player, i) => `
    <div class="admin-row">
      <span class="admin-rank admin-rank-${Math.min(i + 1, 4)}">${i + 1}</span>
      <div class="admin-row-info"><strong class="truncate">${esc(player.name)}</strong></div>
      <strong>${adminNumber(player.score)} pts</strong>
    </div>`).join("");
  const empty = (title, sub) => `<div class="empty-state admin-empty">
      <span class="empty-icon" aria-hidden="true">${icon("flag", "icon icon-lg")}</span>
      <h2>${esc(title)}</h2><p>${esc(sub)}</p></div>`;
  return `
    ${adminSectionHeadHtml("flag", "Find the Liar",
      "Live rooms, players and moderation for the multiplayer game. Rooms expire after a day.")}
    <div class="admin-stats">
      ${adminStatCard("flag", "Active rooms", liar.active_rooms,
        `+${adminNumber(liar.rooms_today)} created today`)}
      ${adminStatCard("users", "Players in rooms", liar.players_now,
        "right now", "tone-amber")}
      ${adminStatCard("chart", "Rounds played", liar.rounds_played,
        "in active rooms")}
      ${adminStatCard("gamepad", "Rooms today", liar.rooms_today,
        "new games started", "tone-amber")}
    </div>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("chart", "Rooms by stage", "Where each live game is right now.")}
      <div class="admin-activity">${phaseTiles}</div>
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("users", "Top players", "Highest scores in active rooms.")}
      ${top || empty("No scores yet", "Scores appear after the first finished round.")}
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("clock", "Recent rooms", "Newest 20 rooms. Delete closes a room for everyone.")}
      ${rooms || empty("No rooms yet", "When friends create a room, it will show up here.")}
    </section>
    <p class="post-meta" style="margin-top:14px">
      <a class="btn btn-small" href="https://mamar-find-the-liar.vercel.app"
        target="_blank" rel="noopener">${icon("flag", "icon icon-sm")} Open Find the Liar</a>
    </p>`;
}

function adminPlayTime(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  if (sec < 60) return sec + "s";
  const h = Math.floor(sec / 3600), min = Math.floor((sec % 3600) / 60);
  return h ? h + "h " + min + "m" : min + "m";
}
function adminTycoonPlayerRow(row, rank = 0) {
  const active = row.last_seen_at
    && (Date.now() - new Date(row.last_seen_at).getTime() < 2 * 60 * 1000);
  return `<div class="admin-row">
    ${rank ? `<span class="admin-rank admin-rank-${Math.min(rank, 4)}" aria-label="Rank ${rank}">${rank}</span>` : ""}
    <div class="admin-row-info">
      <strong class="truncate">${esc(row.player_name || "Guest")}${active ? " 🟢" : ""}</strong>
      <div class="sub truncate">Day ${adminNumber(row.day)} · ${adminNumber(row.outlets)} outlets${row.prestige ? ` · 👑×${adminNumber(row.prestige)}` : ""}
        · served ${adminNumber(row.served)} · ${adminNumber(row.sessions)} visits · ⏱ ${adminPlayTime(row.play_seconds)} played
        · ${active ? "playing now" : esc(timeAgo(row.last_seen_at))}</div>
    </div>
    <strong>৳${adminNumber(row.taka)}</strong>
  </div>`;
}

function adminTycoonHtml(tycoon) {
  if (!tycoon) {
    return `<section class="card admin-panel">
      ${adminSectionHeadHtml("gamepad", "চা-ওয়ালা টাইকুন",
        "The player-stats backend is not set up yet.")}
      <p class="post-meta">${esc(adminData.tycoonError || "Run the game-stats Supabase migration, then refresh.")}</p>
    </section>`;
  }
  const top = (tycoon.top_players || [])
    .map((row, i) => adminTycoonPlayerRow(row, i + 1)).join("");
  const recent = (tycoon.recent_players || [])
    .map((row) => adminTycoonPlayerRow(row)).join("");
  const empty = (title, sub) => `<div class="empty-state admin-empty">
      <span class="empty-icon" aria-hidden="true">${icon("gamepad", "icon icon-lg")}</span>
      <h2>${esc(title)}</h2><p>${esc(sub)}</p></div>`;
  return `
    ${adminSectionHeadHtml("gamepad", "চা-ওয়ালা টাইকুন",
      "How many people are playing the tea-stall tycoon game. Players are anonymous per phone; 🟢 means playing right now.")}
    <div class="admin-stats">
      ${adminStatCard("users", "Playing now", tycoon.active_now,
        "active in the last 2 minutes")}
      ${adminStatCard("users", "Total players", tycoon.total_players,
        `+${adminNumber(tycoon.new_today)} new today`, "tone-amber")}
      ${adminStatCard("chart", "Players today", tycoon.players_today,
        `${adminNumber(tycoon.players_7d)} in the last 7 days`)}
      ${adminStatCard("gamepad", "Total visits", tycoon.total_sessions,
        "separate play sessions", "tone-amber")}
      ${adminStatCard("clock", "Total playing time", adminPlayTime(tycoon.total_play_seconds),
        "all players combined")}
      ${adminStatCard("clock", "Avg per player", adminPlayTime(tycoon.avg_play_seconds),
        "average playing time", "tone-amber")}
    </div>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("chart", "Players, last 14 days", "Different players seen per day.")}
      ${adminSignupsChartHtml(tycoon.players_by_day)}
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("gamepad", "Top players", "Richest cha empires, by taka in hand.")}
      ${top || empty("No players yet", "Stats appear once someone opens the game.")}
    </section>
    <section class="card admin-panel">
      ${adminSectionHeadHtml("clock", "Recent players", "Most recently seen first.")}
      ${recent || empty("No players yet", "Stats appear once someone opens the game.")}
    </section>
    <p class="post-meta" style="margin-top:14px">
      <a class="btn btn-small" href="https://cha-wala-tycoon.vercel.app"
        target="_blank" rel="noopener">${icon("gamepad", "icon icon-sm")} Open চা-ওয়ালা টাইকুন</a>
    </p>`;
}

function adminPageHtml() {
  const body = adminTab === "users"
    ? adminUsersHtml(adminData.users)
    : adminTab === "reports"
      ? adminReportsHtml(adminData.reports)
      : adminTab === "game"
        ? adminGameHtml(adminData.game)
        : adminTab === "liar"
          ? adminLiarHtml(adminData.liar)
          : adminTab === "tycoon"
            ? adminTycoonHtml(adminData.tycoon)
          : adminOverviewHtml(adminData.overview);
  return `<div class="admin-page">
    ${adminHeadHtml()}
    ${adminTabsHtml()}
    ${body}
  </div>`;
}

function adminSkeletonHtml() {
  return `<div class="admin-page" role="status" aria-label="Loading admin dashboard">
    ${adminHeadHtml()}
    <div class="admin-skeleton-tabs" aria-hidden="true">
      <span></span><span></span><span></span><span></span>
    </div>
    <div class="admin-stats" aria-hidden="true">
      ${"<span class=\"admin-skeleton-card\"></span>".repeat(6)}
    </div>
    <span class="admin-skeleton-panel" aria-hidden="true"></span>
  </div>`;
}

function adminErrorHtml(error) {
  return `<div class="admin-page">
    ${adminHeadHtml()}
    <div class="card empty-state">
      <span class="empty-icon" aria-hidden="true">${icon("alert", "icon icon-lg")}</span>
      <h2>Could not load the dashboard</h2>
      <p>${esc(friendlyError(error))}</p>
      <p style="margin-top:18px">
        <button type="button" class="btn btn-primary" data-action="admin-refresh">
          ${icon("refresh", "icon icon-sm")} Try again</button></p>
    </div>
  </div>`;
}

async function renderAdmin() {
  if (!isCurrentUserAdmin()) {
    // No RPC is even called: the database would refuse anyway.
    viewEl.innerHTML = `${pageHeadHtml("Admin", "Owner tools for Mamar Tong.")}
      <div class="card empty-state">
        <span class="empty-icon" aria-hidden="true">${icon("lock", "icon icon-lg")}</span>
        <h2>Admins only</h2>
        <p>This page is for the Mamar Tong owner. Your account does not have
           admin access, so there is nothing to see here.</p>
        <p style="margin-top:18px"><a class="btn btn-primary" href="#/home" data-nav="home">
          ${icon("home", "icon icon-sm")} Go to Home</a></p>
      </div>`;
    return;
  }
  viewEl.innerHTML = adminSkeletonHtml();
  try {
    await loadAdminData();
  } catch (error) {
    if (currentView === "admin") viewEl.innerHTML = adminErrorHtml(error);
    return;
  }
  if (currentView !== "admin") return;
  viewEl.innerHTML = adminPageHtml();
}

/* Report a post or a person. The row lands in public.reports; only the
   reporter and admins (via RPC) can ever read it. */
function openReportModal({ postId = "", userId = "", label = "" } = {}) {
  const reasons = ["Spam", "Harassment", "Inappropriate", "Other"];
  openModal(`<h2>Report ${esc(label || "this")}</h2>
    <p class="post-meta">Tell the admin what is wrong. The other person will
      not be told who reported them.</p>
    <form id="report-form" data-post="${esc(postId)}" data-user="${esc(userId)}">
      <div class="field">
        <label for="report-reason">Reason</label>
        <select id="report-reason" required>
          ${reasons.map((r) => `<option value="${r}">${r}</option>`).join("")}
        </select>
      </div>
      <div class="field">
        <label for="report-details">Details (optional)</label>
        <textarea id="report-details" class="auto-grow" data-max-height="160"
          maxlength="900" rows="2"
          placeholder="Anything the admin should know?"></textarea>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal-button>Cancel</button>
        <button type="submit" class="btn btn-primary">
          ${icon("flag", "icon icon-sm")} Send report</button>
      </div>
    </form>`);
}

/* ---------------- Auth screens ---------------- */

function authHeroHtml() {
  return `<div class="auth-hero">
    <img src="assets/logo.svg" alt="Mamar Tong logo — a glass of cha under a tea-stall awning">
    <h1>Mamar <span>Tong</span></h1>
    <p>Cha gorom, adda hok chorom. Your people, your posts, your inbox.</p>
    <div class="auth-features" aria-hidden="true">
      <span>${icon("home", "icon icon-sm")} Posts</span>
      <span>${icon("users", "icon icon-sm")} Friends</span>
      <span>${icon("inbox", "icon icon-sm")} Inbox</span>
    </div>
  </div>`;
}

function renderAuth(mode = "login", error = "", ok = "") {
  appEl.hidden = true;
  authEl.hidden = false;
  const disabled = CONFIGURED ? "" : "disabled";
  const notice = SECRET_KEY_PASTED
    ? `<div class="form-error"><strong>Owner warning:</strong> the key in
        <code>js/config.js</code> looks like the Supabase <em>service_role / secret</em>
        key. Mamar Tong refuses to run with it, because it bypasses all security
        rules. Replace it with the <em>anon / publishable</em> key — and if the
        secret key was ever published or committed, rotate it in Supabase
        immediately (deleting the commit is not enough).</div>`
    : CONFIGURED ? "" : `<div class="form-error">
      This website is not connected to its database yet, so sign-up is paused.
      The owner needs to finish the Supabase steps in README.md first.</div>`;

  const loginForm = `
    <form id="login-form">
      <div class="field">
        <label for="login-identifier">Email or username</label>
        <input id="login-identifier" type="text" autocomplete="username"
          placeholder="you@example.com or your_username" required ${disabled}>
        <div class="hint">Log in with your email address, or with your @username.</div>
      </div>
      <div class="field">
        <label for="login-password">Password</label>
        <input id="login-password" type="password" autocomplete="current-password" required ${disabled}>
      </div>
      <button type="submit" class="btn btn-primary btn-block" ${disabled}>Log in</button>
      <p style="text-align:center;margin:12px 0 0">
        <button type="button" class="btn btn-ghost btn-small"
          data-action="forgot-password" ${disabled}>Forgot your password?</button>
      </p>
    </form>`;

  const signupForm = `
    <form id="signup-form">
      <div class="field">
        <label for="signup-name">Your name</label>
        <input id="signup-name" type="text" maxlength="80" autocomplete="name" required ${disabled}>
      </div>
      <div class="field">
        <label for="signup-username">Username</label>
        <input id="signup-username" type="text" maxlength="30" autocomplete="username"
          pattern="[a-z0-9_]{3,30}" required ${disabled}>
        <div class="hint">Lowercase letters, numbers and underscores. This becomes your @username.</div>
      </div>
      <div class="field">
        <label for="signup-email">Email</label>
        <input id="signup-email" type="email" autocomplete="email" required ${disabled}>
      </div>
      <div class="field">
        <label for="signup-password">Password</label>
        <input id="signup-password" type="password" autocomplete="new-password"
          minlength="10" required ${disabled}>
        <div class="hint">At least 10 characters. This is your Mamar Tong account password.</div>
      </div>
      <button type="submit" class="btn btn-primary btn-block" ${disabled}>Create my account</button>
    </form>`;

  authEl.innerHTML = `<section class="auth-card">
    ${authHeroHtml()}
    ${notice}
    ${error ? `<div class="form-error">${esc(error)}</div>` : ""}
    ${ok ? `<div class="form-ok">${esc(ok)}</div>` : ""}
    <div class="auth-tabs" role="tablist">
      <button type="button" data-auth-mode="login" class="${mode === "login" ? "active" : ""}">Log in</button>
      <button type="button" data-auth-mode="signup" class="${mode === "signup" ? "active" : ""}">Sign up</button>
    </div>
    ${mode === "login" ? loginForm : signupForm}
  </section>`;
}

function renderSetupProfile(error = "") {
  appEl.hidden = true;
  authEl.hidden = false;
  authEl.innerHTML = `<section class="auth-card">
    ${authHeroHtml()}
    <h2 style="text-align:center">Finish your profile</h2>
    <p class="post-meta" style="text-align:center">
      One last step — choose how you appear on Mamar Tong.</p>
    ${error ? `<div class="form-error">${esc(error)}</div>` : ""}
    <form id="setup-profile-form">
      <div class="field">
        <label for="setup-name">Your name</label>
        <input id="setup-name" type="text" maxlength="80" required>
      </div>
      <div class="field">
        <label for="setup-username">Username</label>
        <input id="setup-username" type="text" maxlength="30"
          pattern="[a-z0-9_]{3,30}" required>
        <div class="hint">Lowercase letters, numbers and underscores, 3–30 characters.</div>
      </div>
      <div class="field">
        <label for="setup-hometown">Hometown (optional)</label>
        <input id="setup-hometown" type="text" maxlength="80">
      </div>
      <button type="submit" class="btn btn-primary btn-block">Start using Mamar Tong</button>
    </form>
    <p style="text-align:center"><button type="button" class="btn btn-ghost" data-action="logout">Log out</button></p>
  </section>`;
}

function renderResetPassword(error = "") {
  appEl.hidden = true;
  authEl.hidden = false;
  authEl.innerHTML = `<section class="auth-card">
    ${authHeroHtml()}
    <h2 style="text-align:center">Choose a new password</h2>
    ${error ? `<div class="form-error">${esc(error)}</div>` : ""}
    <form id="reset-password-form">
      <div class="field">
        <label for="reset-password">New password</label>
        <input id="reset-password" type="password" autocomplete="new-password"
          minlength="10" required>
        <div class="hint">At least 10 characters.</div>
      </div>
      <button type="submit" class="btn btn-primary btn-block">Save new password</button>
    </form>
  </section>`;
}

/* ---------------- Navigation, badges, realtime ---------------- */

const PAGE_TITLES = {
  home: "Home",
  friends: "Friends",
  search: "Search",
  inbox: "Inbox",
  chat: "Inbox",
  notifications: "Notifications",
  profile: "Profile",
  "edit-profile": "Edit profile",
  post: "Post",
  admin: "Admin",
  "not-found": "Page not found",
};

function renderNotFound() {
  viewEl.innerHTML = `${pageHeadHtml("Page not found", "That page is not on Mamar Tong.")}
    <div class="card empty-state">
      <img class="empty-logo" src="assets/logo.svg" alt="" aria-hidden="true">
      <h2>This adda corner is empty</h2>
      <p>The link may be old or mistyped. Head back home for the latest posts.</p>
      <p style="margin-top:18px"><a class="btn btn-primary" href="#/home" data-nav="home">
        ${icon("home", "icon icon-sm")} Go to Home</a></p>
    </div>`;
}

const RENDERERS = {
  home: renderHome,
  friends: renderFriends,
  search: renderSearch,
  inbox: renderInbox,
  chat: renderChat,
  notifications: renderNotifications,
  profile: renderProfile,
  "edit-profile": async () => renderEditProfile(),
  post: (params) => renderSinglePost(params.id, params.comment || ""),
  admin: renderAdmin,
  "not-found": async () => renderNotFound(),
};

/* Separate pages via hash routes (#/home, #/inbox/<id>, #/profile/<username>…)
   so back/forward, refresh and deep links work on static hosting. */
function routePathFor(viewName, params = {}) {
  switch (viewName) {
    case "home": return "#/home";
    case "friends": return "#/friends";
    case "search":
      return params.q ? `#/search?q=${encodeURIComponent(params.q)}` : "#/search";
    case "inbox": return "#/inbox";
    case "chat": return `#/inbox/${encodeURIComponent(params.id || "")}`;
    case "notifications": return "#/notifications";
    case "profile": {
      const key = params.username ||
        (params.id && currentProfile && params.id === currentProfile.id
          ? currentProfile.username : params.id);
      return key ? `#/profile/${encodeURIComponent(key)}` : "#/profile";
    }
    case "edit-profile": return "#/edit-profile";
    case "admin": return "#/admin";
    case "post": return `#/post/${encodeURIComponent(params.id || "")}` +
      (params.comment ? `?comment=${encodeURIComponent(params.comment)}` : "");
    default: return `#/${viewName}`;
  }
}

function parseRoute(hash = window.location.hash) {
  const raw = String(hash || "");
  // Supabase auth links put tokens in the fragment — never treat as a route.
  if (!raw || raw === "#" || raw === "#/") return { view: "home", params: {}, path: "#/home" };
  if (!raw.startsWith("#/")) return null;
  const [pathPart, queryPart = ""] = raw.slice(2).split("?");
  const segments = pathPart.split("/").filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  const query = new URLSearchParams(queryPart);
  const [head, arg] = segments;
  switch (head) {
    case "home": {
      // Cha Catcher "Share score" deep link:
      // #/home?share-score&score=2766&caught=99&combo=5&level=19&difficulty=easy&rank=1
      if (!query.has("share-score")) return { view: "home", params: {}, path: "#/home" };
      const num = (key, max) => {
        const n = Math.floor(Number(query.get(key)));
        return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0;
      };
      const difficulty = ["easy", "normal", "hard"].includes(query.get("difficulty"))
        ? query.get("difficulty") : "";
      const shareScore = {
        score: num("score", 100000), caught: num("caught", 100000),
        combo: num("combo", 5), level: num("level", 1000),
        rank: num("rank", 1000000), difficulty,
      };
      return { view: "home", params: { shareScore }, path: raw };
    }
    case "friends": return { view: "friends", params: {}, path: "#/friends" };
    case "search": {
      const q = query.get("q") || "";
      return { view: "search", params: { q }, path: routePathFor("search", { q }) };
    }
    case "inbox":
      return arg
        ? { view: "chat", params: { id: arg }, path: routePathFor("chat", { id: arg }) }
        : { view: "inbox", params: {}, path: "#/inbox" };
    case "chat":
      return arg
        ? { view: "chat", params: { id: arg }, path: routePathFor("chat", { id: arg }) }
        : { view: "not-found", params: {}, path: raw };
    case "notifications": return { view: "notifications", params: {}, path: "#/notifications" };
    case "profile":
      return arg
        ? { view: "profile", params: { username: arg }, path: routePathFor("profile", { username: arg }) }
        : { view: "profile", params: {}, path: "#/profile" };
    case "edit-profile": return { view: "edit-profile", params: {}, path: "#/edit-profile" };
    case "admin": return { view: "admin", params: {}, path: "#/admin" };
    case "post": {
      const comment = query.get("comment") || "";
      return arg
        ? { view: "post", params: { id: arg, comment },
            path: routePathFor("post", { id: arg, comment }) }
        : { view: "not-found", params: {}, path: raw };
    }
    default:
      return { view: "not-found", params: {}, path: raw };
  }
}

function closeMenus() {
  const menu = document.getElementById("user-menu");
  const menuButton = document.getElementById("user-menu-button");
  if (menu) menu.hidden = true;
  if (menuButton) menuButton.setAttribute("aria-expanded", "false");
  const drawer = document.getElementById("menu-drawer");
  const backdrop = document.getElementById("drawer-backdrop");
  const menuBtn = document.getElementById("menu-button");
  if (drawer) {
    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
  }
  if (backdrop) backdrop.hidden = true;
  if (menuBtn) menuBtn.setAttribute("aria-expanded", "false");
  document.body.classList.remove("drawer-open");
}

function updateShellProfile() {
  if (!currentProfile) return;
  const set = (id, html) => {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
  };
  const setText = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set("topbar-profile", avatarHtml(currentProfile));
  set("user-menu-avatar", avatarHtml(currentProfile));
  set("drawer-avatar", avatarHtml(currentProfile));
  setText("topbar-name", currentProfile.display_name.split(" ")[0]);
  setText("user-menu-display-name", currentProfile.display_name);
  setText("user-menu-username", `@${currentProfile.username}`);
  setText("drawer-display-name", currentProfile.display_name);
  setText("drawer-username", `@${currentProfile.username}`);
  // Admin entries exist in the shell but stay hidden unless this account
  // is an admin (pre-migration profiles have no is_admin -> hidden).
  syncActiveStatusToggle();
  const showAdmin = currentProfile.is_admin === true;
  document.querySelectorAll("[data-admin-nav]").forEach((el) => {
    el.hidden = !showAdmin;
  });
}

async function navigate(viewName, params = {}, options = {}) {
  if (!currentProfile) {
    pendingRoute = { view: viewName, params };
    return;
  }
  const path = options.path || routePathFor(viewName, params);
  const sameRoute = path === currentRoutePath && currentView === viewName;
  renderToken += 1;
  currentView = viewName;
  currentParams = params;
  currentRoutePath = path;
  closeMenus();
  if (viewName !== "chat") {
    clearInterval(chatPollTimer);
    chatPollTimer = null;
    replyingTo = null;
    closeMessageReactionPicker();
    stopVoiceRecording({ discard: true });
  }
  document.body.dataset.page = viewName;
  viewEl.dataset.page = viewName;
  const bottomNav = document.querySelector(".bottom-nav");
  if (bottomNav) bottomNav.hidden = viewName !== "home";
  document.title = `${PAGE_TITLES[viewName] || "Mamar Tong"} · Mamar Tong`;
  document.querySelectorAll("[data-nav]").forEach((el) => {
    const target = el.dataset.nav;
    const active =
      target === viewName ||
      (target === "inbox" && viewName === "chat") ||
      (target === "profile" && viewName === "edit-profile" && el.closest(".menu-bar, .sidebar, .bottom-nav"));
    el.classList.toggle("active", Boolean(active));
    if (active) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });
  if (!options.fromHash && window.location.hash !== path) {
    if (options.replace) history.replaceState(null, "", path);
    else history.pushState(null, "", path);
  }
  if (!sameRoute && viewName !== "chat") window.scrollTo(0, 0);
  // Subtle enter transition on real page changes only — never on the
  // first paint and never on same-page refreshes (those swap in place).
  if (hasPaintedView && !sameRoute) {
    viewEl.classList.remove("view-enter");
    void viewEl.offsetWidth; // restart the animation
    viewEl.classList.add("view-enter");
  }
  try {
    await RENDERERS[viewName](params);
    hasPaintedView = true;
    initAutoGrow(viewEl);
    queuePresenceRefresh();
  } catch (error) {
    logError("app", error);
    // Offline reading: show the saved view instead of an error page.
    const cached = cachedViewHtml(viewCacheKeyFor(viewName, params));
    if (cached && (isOfflineNow() || isNetworkError(error))) {
      paintViewHtml(offlineNoticeHtml() + cached);
      hasPaintedView = true;
      initAutoGrow(viewEl);
      if (viewName === "chat" && params.id) {
        appendQueuedMessages(params.id).catch(() => {});
      }
      return;
    }
    viewEl.innerHTML = `${pageHeadHtml("Something went wrong")}
      <div class="card empty-state error-state">
        <span class="empty-icon" aria-hidden="true">${icon("alert", "icon icon-lg")}</span>
        <h2>That did not load</h2>
        <p>${esc(friendlyError(error))}</p>
        <button type="button" class="btn btn-primary" data-action="retry-view">
          ${icon("refresh", "icon icon-sm")} Try again</button>
      </div>`;
  }
  refreshBadges();
}

window.addEventListener("hashchange", () => {
  const route = parseRoute();
  if (!route) return;
  if (!currentProfile) {
    pendingRoute = route;
    return;
  }
  if (route.path === currentRoutePath && route.view === currentView) return;
  navigate(route.view, route.params, { fromHash: true, path: route.path });
});

function setBadge(kind, count) {
  document.querySelectorAll(`[data-badge="${kind}"]`).forEach((el) => {
    el.hidden = !count;
    el.style.display = count ? "" : "none";
    el.textContent = count > 99 ? "99+" : String(count);
  });
  // Back-compat with the old single ids, if present.
  const legacy = document.getElementById(
    kind === "inbox" ? "inbox-badge" : "notifications-badge");
  if (legacy && !legacy.dataset.badge) {
    legacy.hidden = !count;
    legacy.textContent = count > 99 ? "99+" : String(count);
  }
}

async function refreshBadges(force = false) {
  if (!db || !currentUser || !currentProfile) return;
  if (badgeRefreshInFlight) { badgeRefreshQueued = true; return badgeRefreshInFlight; }
  if (!force && Date.now() - lastBadgeRefreshAt < 8000) return;
  lastBadgeRefreshAt = Date.now();
  badgeRefreshInFlight = (async () => {
    try {
      const { count } = await db
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .eq("is_read", false);
      setBadge("notifications", count || 0);

      const conversations = await loadConversations();
      if (currentView === "inbox" || currentView === "chat") {
        currentConversations = conversations;
      }
      const unread = conversations.reduce((sum, c) => sum + c.unread, 0);
      setBadge("inbox", unread);
    } catch (error) {
      logError("badge refresh", error);
    } finally {
      badgeRefreshInFlight = null;
      if (badgeRefreshQueued) {
        badgeRefreshQueued = false;
        refreshBadges(true);
      }
    }
  })();
  return badgeRefreshInFlight;
}

function subscribeRealtime() {
  if (realtimeChannel) {
    db.removeChannel(realtimeChannel);
    realtimeChannel = null;
  }
  realtimeChannel = db
    .channel("mamar-tong-live")
    .on("postgres_changes",
      { event: "INSERT", schema: "public", table: "messages" },
      (payload) => {
        refreshBadges();
        if (currentView === "chat" && payload.new.conversation_id === currentParams.id) {
          loadChatMessages(currentParams.id, currentChatIsGroup).catch(() => {});
          db.rpc("mark_conversation_read", { conv_id: currentParams.id })
            .then(() => refreshBadges());
        } else if (currentView === "inbox") {
          refreshInboxInPlace();
        }
      })
    .on("postgres_changes",
      { event: "*", schema: "public", table: "conversation_members" },
      (payload) => {
        const row = payload.new && payload.new.conversation_id
          ? payload.new : payload.old;
        if (currentView === "chat" && row &&
            row.conversation_id === currentParams.id) {
          chatRenderSignature = "";
          loadChatMessages(currentParams.id, currentChatIsGroup,
            { force: true }).catch(() => {});
        } else if (currentView === "inbox") {
          refreshInboxInPlace();
        }
      })
    .on("postgres_changes",
      { event: "*", schema: "public", table: "message_reactions" },
      () => {
        if (currentView === "chat") {
          chatRenderSignature = "";
          loadChatMessages(currentParams.id, currentChatIsGroup,
            { force: true }).catch(() => {});
        }
      })
    .on("postgres_changes",
      { event: "UPDATE", schema: "public", table: "conversations" },
      (payload) => {
        if (currentView === "chat" && payload.new.id === currentParams.id) {
          currentConversation = { ...currentConversation, ...payload.new };
          const card = document.querySelector(".chat-card");
          if (card) card.dataset.theme = chatThemeKey(payload.new);
          chatRenderSignature = "";
          loadChatMessages(currentParams.id, currentChatIsGroup,
            { force: true }).catch(() => {});
        } else if (currentView === "inbox") {
          refreshInboxInPlace();
        }
      })
    .on("postgres_changes",
      { event: "INSERT", schema: "public", table: "notifications" },
      () => {
        refreshBadges();
        if (currentView === "notifications") renderNotifications().catch(() => {});
      })
    .on("postgres_changes",
      { event: "INSERT", schema: "public", table: "posts" },
      (payload) => {
        if (currentView === "home" && payload.new.author_id !== currentUser.id) {
          toast("A new post just landed in your feed. Refresh Home to see it.");
        }
      })
    .subscribe();
}

/* ---------------- Session handling ---------------- */

async function doLogout() {
  try { sessionStorage.setItem("mt-explicit-logout", "1"); } catch (e) {}
  const uid = currentUser && currentUser.id;
  clearViewCache();
  const api = offlineApi();
  if (api) await api.clearUserData(uid).catch(() => {});
  offlineSessionOnly = false;
  if (db) { try { await db.auth.signOut(); } catch (e) { /* offline */ } }
  if (currentProfile) await handleSession(null);
}

async function handleSession(session) {
  if (!session || !session.user) {
    // Offline open: no live session could be verified, but this device
    // has a saved profile from a previous login (wiped on logout).
    // Show saved chats/feed and queue sends; flush waits for real auth.
    const api = offlineApi();
    const saved = api && api.savedProfile();
    let explicitLogout = false;
    try { explicitLogout = sessionStorage.getItem("mt-explicit-logout") === "1"; } catch (e) {}
    if (saved && isOfflineNow() && !explicitLogout && !passwordRecovery) {
      offlineSessionOnly = true;
      currentUser = { id: saved.id };
      currentProfile = saved;
      profileCache.set(saved.id, saved);
      if (api) api.setUser(saved.id);
      authEl.hidden = true; authEl.innerHTML = "";
      appEl.hidden = false;
      updateShellProfile();
      const route = pendingRoute || parseRoute() || { view: "home", params: {} };
      pendingRoute = null;
      await navigate(route.view, route.params,
        { replace: true, path: route.path || routePathFor(route.view, route.params) });
      return;
    }
    stopPresence();
    clearViewCache();
    if (api) api.clearUserData().catch(() => {});
    currentConversations = [];
    hasPaintedView = false;
    currentUser = null;
    currentProfile = null;
    document.title = "Mamar Tong — Our own Adda place";
    delete document.body.dataset.page;
    closeMenus();
    if (realtimeChannel && db) {
      db.removeChannel(realtimeChannel);
      realtimeChannel = null;
    }
    renderAuth("login");
    return;
  }

  const isNewUser = !currentUser || currentUser.id !== session.user.id;
  if (isNewUser && currentUser) clearViewCache();
  currentUser = session.user;

  if (passwordRecovery) {
    renderResetPassword();
    return;
  }

  const { data: profile, error } = await db
    .from("profiles").select(PROFILE_COLUMNS).eq("id", currentUser.id).maybeSingle();
  if (error) {
    // Offline with a valid saved session: use the cached profile.
    const api = offlineApi();
    const saved = api && api.savedProfile();
    if (saved && saved.id === currentUser.id && isNetworkError(error)) {
      offlineSessionOnly = false;
      currentProfile = saved;
      profileCache.set(saved.id, saved);
      if (api) api.setUser(saved.id);
      authEl.hidden = true; authEl.innerHTML = "";
      appEl.hidden = false;
      updateShellProfile();
      const route = pendingRoute || parseRoute() || { view: "home", params: {} };
      pendingRoute = null;
      await navigate(route.view, route.params,
        { replace: true, path: route.path || routePathFor(route.view, route.params) });
      return;
    }
    renderAuth("login", friendlyError(error));
    return;
  }
  if (!profile) {
    currentProfile = null;
    renderSetupProfile();
    return;
  }

  currentProfile = profile;
  offlineSessionOnly = false;
  profileCache.set(profile.id, profile);
  const api = offlineApi();
  if (api) { api.saveProfile(profile); api.setUser(profile.id); }
  try { sessionStorage.removeItem("mt-explicit-logout"); } catch (e) {}
  startPresence();
  authEl.hidden = true;
  authEl.innerHTML = "";
  appEl.hidden = false;
  updateShellProfile();
  subscribeRealtime();
  if (isNewUser || appEl.hidden) {
    const route = pendingRoute || parseRoute() || { view: "home", params: {} };
    pendingRoute = null;
    await navigate(route.view, route.params,
      { replace: true, path: route.path || routePathFor(route.view, route.params) });
  }
  refreshBadges();
  flushOutbox().catch(() => {});
}

async function init() {
  if (window.location.hash.includes("type=recovery")) {
    passwordRecovery = true;
  }
  pendingRoute = parseRoute();
  if (!CONFIGURED) {
    const banner = document.getElementById("setup-banner");
    banner.hidden = false;
    if (SECRET_KEY_PASTED) {
      banner.innerHTML = "<strong>Owner warning:</strong> js/config.js contains what " +
        "looks like the Supabase service_role / secret key. Replace it with the " +
        "anon / publishable key, and rotate the secret key in Supabase if it was " +
        "ever published.";
    }
    renderAuth("signup");
    return;
  }
  if (!window.supabase || !window.supabase.createClient) {
    const api = offlineApi();
    if (api && api.savedProfile() && isOfflineNow()) {
      await handleSession(null); // cached offline open (db stays null)
      return;
    }
    document.getElementById("setup-banner").hidden = false;
    renderAuth("login",
      "The Supabase library could not load. Check your internet connection and refresh.");
    return;
  }
  db = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);
  const { data } = await db.auth.getSession();
  await handleSession(data.session);
  db.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") passwordRecovery = true;
    // Defer: calling Supabase APIs directly inside this callback can deadlock.
    setTimeout(() => { handleSession(session).catch((e) => logError("session", e)); }, 0);
  });
}

/* ---------------- Comments & sharing ---------------- */

/* ---------------- Comments: threads + reactions ----------------
   Replies are one level deep (Facebook-style): replying to a reply
   attaches to the top-level parent and mentions the person answered.
   Comment reactions reuse the post-reaction picker pattern. Both are
   feature-detected so plain comments keep working pre-migration. */

function isMissingCommentUpgrade(error) {
  const msg = (error && error.message) || String(error || "");
  return /comment_reactions|parent_id|reply_to_user_id|comment_id|schema cache|Could not find the (table|column)/i.test(msg);
}

function commentUpgradeToast(feature) {
  toast(`${feature} is not set up yet — the owner needs to run the comment replies update in Supabase.`, true);
}

function commentContentHtml(content) {
  return esc(content).replace(/@([a-z0-9_]{2,30})/gi,
    '<span class="mention">@$1</span>');
}

function commentReactionSummaryHtml(commentId, counts) {
  const total = REACTIONS.reduce((sum, [key]) => sum + (counts[key] || 0), 0);
  if (!total) return "";
  const chips = REACTIONS.filter(([key]) => counts[key])
    .sort((a, b) => (counts[b[0]] || 0) - (counts[a[0]] || 0)).slice(0, 3)
    .map(([key, emoji, label]) => `<span class="reaction-chip reaction-${key}" title="${label}"><span class="reaction-emoji" aria-hidden="true">${emoji}</span><span>${counts[key]}</span></span>`)
    .join("");
  return `<button type="button" class="reaction-counts comment-reaction-counts"
      data-action="view-comment-reactions" data-id="${esc(commentId)}"
      aria-label="See who reacted (${total})" title="See who reacted">${chips}<span class="reaction-total">${total}</span></button>`;
}

function commentReactButtonHtml(comment, myReaction) {
  const [, emoji, label] = reactionMeta(myReaction || "like");
  return `<span class="react-wrap comment-react-wrap">
    <button type="button" class="comment-action-btn react-btn comment-react-btn ${myReaction ? `active reacted-${myReaction}` : ""}"
      data-action="comment-react" data-id="${esc(comment.id)}"
      data-post="${esc(comment.post_id)}" data-my-reaction="${esc(myReaction || "")}"
      aria-haspopup="menu" aria-expanded="false" aria-pressed="${Boolean(myReaction)}"
      aria-label="${myReaction ? `You reacted ${label}. Tap to remove, long-press or hover for more reactions` : "Like this comment. Long-press or hover for more reactions"}">
      ${myReaction ? `<span class="react-btn-emoji" aria-hidden="true">${emoji}</span>` : icon("thumb", "icon icon-xs")}
      <span class="react-btn-label">${myReaction ? label : "Like"}</span>
    </button>
    <span class="react-picker comment-react-picker" role="menu" aria-label="Choose a reaction">
      ${REACTIONS.map(([key, e, l]) => `<button type="button" role="menuitemradio"
        class="react-choice ${myReaction === key ? "active" : ""}" data-action="comment-react-pick"
        data-id="${esc(comment.id)}" data-post="${esc(comment.post_id)}"
        data-reaction="${key}" data-label="${l}"
        aria-checked="${myReaction === key}" aria-label="${l}" title="${l}">
        <span class="react-choice-emoji" aria-hidden="true">${e}</span>
        <span class="react-choice-label">${l}</span>
      </button>`).join("")}
    </span>
  </span>`;
}

function renderCommentReactButton(btn, myReaction) {
  const [, emoji, label] = reactionMeta(myReaction || "like");
  btn.dataset.myReaction = myReaction || "";
  btn.className = `comment-action-btn react-btn comment-react-btn ${myReaction ? `active reacted-${myReaction}` : ""}`;
  btn.setAttribute("aria-pressed", String(Boolean(myReaction)));
  btn.setAttribute("aria-label", myReaction
    ? `You reacted ${label}. Tap to remove, long-press or hover for more reactions`
    : "Like this comment. Long-press or hover for more reactions");
  btn.innerHTML = `${myReaction
    ? `<span class="react-btn-emoji" aria-hidden="true">${emoji}</span>`
    : icon("thumb", "icon icon-xs")}<span class="react-btn-label">${myReaction ? label : "Like"}</span>`;
  const wrap = btn.closest(".react-wrap");
  if (wrap) wrap.querySelectorAll(".react-choice").forEach((choice) => {
    const active = choice.dataset.reaction === myReaction;
    choice.classList.toggle("active", active);
    choice.setAttribute("aria-checked", String(active));
  });
}

function updateCommentReactionSummary(commentEl, previous, next) {
  if (!commentEl) return;
  let counts = {};
  try { counts = JSON.parse(commentEl.dataset.reactionCounts || "{}"); } catch { counts = {}; }
  if (previous) counts[previous] = Math.max(0, (counts[previous] || 0) - 1);
  if (next) counts[next] = (counts[next] || 0) + 1;
  commentEl.dataset.reactionCounts = JSON.stringify(counts);
  const slot = commentEl.querySelector(":scope > .comment-main .comment-reaction-slot");
  if (slot) slot.innerHTML = commentReactionSummaryHtml(commentEl.dataset.commentId, counts);
}

async function setCommentReaction(btn, commentId, next) {
  const previous = btn.dataset.myReaction || null;
  if (previous === next) next = null;
  const commentEl = btn.closest("[data-comment-id]");
  renderCommentReactButton(btn, next);
  updateCommentReactionSummary(commentEl, previous, next);
  closePostReactionPickers();
  try {
    if (!next) {
      const { error } = await db.from("comment_reactions").delete()
        .eq("comment_id", commentId).eq("user_id", currentUser.id);
      if (error) throw error;
    } else {
      const { error } = await db.from("comment_reactions").upsert(
        { comment_id: commentId, user_id: currentUser.id, reaction: next },
        { onConflict: "comment_id,user_id" });
      if (error) throw error;
    }
  } catch (error) {
    if (isNetworkError(error)) {
      try {
        await queueOutboxItem("comment-reaction",
          { comment_id: commentId, reaction: next });
        toast("📴 Offline — reaction queued.");
        return;
      } catch (e) { /* roll back below */ }
    }
    renderCommentReactButton(btn, previous);
    updateCommentReactionSummary(commentEl, next, previous);
    if (isMissingCommentUpgrade(error)) {
      commentReactionsAvailable = false;
      commentUpgradeToast("Comment reactions");
    } else {
      toast(friendlyError(error), true);
    }
  }
}

function commentHtml(comment, author, reactionInfo, isReply) {
  const counts = reactionInfo ? reactionInfo.counts : {};
  const myReaction = reactionInfo ? reactionInfo.mine : null;
  const mine = comment.author_id === currentUser.id;
  const name = author ? author.display_name : "Former member";
  return `<div class="comment ${isReply ? "comment-reply" : ""}" data-comment-id="${esc(comment.id)}"
      data-reaction-counts="${esc(JSON.stringify(counts))}">
    ${avatarHtml(author, "sm")}
    <div class="comment-main">
      <div class="comment-body">
        <strong class="truncate-inline" title="${esc(name)}">${esc(name)}</strong>
        <span class="post-meta">@${esc(author ? author.username : "unknown")} · ${esc(timeAgo(comment.created_at))}</span>
        <div class="comment-content">${commentContentHtml(comment.content)}</div>
      </div>
      <div class="comment-actions">
        ${commentReactionsAvailable ? commentReactButtonHtml(comment, myReaction) : ""}
        ${commentRepliesAvailable ? `<button type="button" class="comment-action-btn"
            data-action="reply-comment" data-id="${esc(comment.id)}"
            data-post="${esc(comment.post_id)}"
            data-parent="${esc(comment.parent_id || comment.id)}"
            data-author="${esc(comment.author_id)}"
            data-username="${esc(author ? author.username : "")}">
            ${icon("reply", "icon icon-xs")} Reply</button>` : ""}
        <span class="comment-reaction-slot">${commentReactionSummaryHtml(comment.id, counts)}</span>
        ${mine
          ? `${commentRepliesAvailable ? `<button type="button" class="comment-action-btn" data-action="edit-comment"
               data-id="${esc(comment.id)}" data-post="${esc(comment.post_id)}"
               aria-label="Edit comment" title="Edit comment">${icon("edit", "icon icon-xs")} Edit</button>` : ""}
             <button type="button" class="comment-action-btn" data-action="delete-comment"
               data-id="${esc(comment.id)}" data-post="${esc(comment.post_id)}"
               aria-label="Delete comment" title="Delete comment">${icon("trash", "icon icon-xs")} Delete</button>`
          : `<button type="button" class="comment-action-btn" data-action="report-comment"
               data-id="${esc(comment.post_id)}" data-author="${esc(comment.author_id)}"
               aria-label="Report this comment" title="Report this comment">${icon("flag", "icon icon-xs")} Report</button>`}
      </div>
      <div class="comment-edit-slot"></div>
    </div>
  </div>`;
}

function replyComposerHtml(postId, parentId, replyToUserId, username) {
  const mention = username && replyToUserId !== currentUser.id
    ? `@${username} ` : "";
  return `<form class="comment-form comment-reply-form" data-post="${esc(postId)}"
      data-parent="${esc(parentId)}" data-reply-to="${esc(replyToUserId || "")}">
    ${avatarHtml(currentProfile, "sm")}
    <label class="visually-hidden" for="reply-input-${esc(parentId)}">Write a reply</label>
    <textarea id="reply-input-${esc(parentId)}" class="auto-grow comment-input"
      rows="1" data-max-height="140" maxlength="2000" autocomplete="off"
      enterkeyhint="send"
      placeholder="${username ? `Reply to @${esc(username)}…` : "Write a reply…"}">${esc(mention)}</textarea>
    <button type="submit" class="btn btn-small btn-primary">${icon("send", "icon icon-xs")} Reply</button>
    <button type="button" class="btn btn-small btn-ghost" data-action="cancel-reply"
      data-parent="${esc(parentId)}">Cancel</button>
  </form>`;
}

async function loadComments(postId) {
  const box = document.getElementById(`comments-${postId}`);
  if (!box) return;
  box.innerHTML = loadingHtml("Loading comments…");
  let data = null;
  if (commentRepliesAvailable) {
    const res = await db.from("comments")
      .select("id, post_id, author_id, content, created_at, parent_id, reply_to_user_id")
      .eq("post_id", postId)
      .order("created_at", { ascending: true }).limit(500);
    if (res.error && isMissingCommentUpgrade(res.error)) {
      commentRepliesAvailable = false;
      commentReactionsAvailable = false;
    } else if (res.error) {
      throw res.error;
    } else {
      data = res.data;
    }
  }
  if (!data) {
    const res = await db.from("comments")
      .select("id, post_id, author_id, content, created_at")
      .eq("post_id", postId)
      .order("created_at", { ascending: true }).limit(500);
    if (res.error) throw res.error;
    data = (res.data || []).map((c) => ({ ...c, parent_id: null }));
  }
  const comments = data || [];

  // Comment reactions (counts + mine), feature-detected.
  const reactionInfo = new Map();
  if (commentReactionsAvailable && comments.length) {
    const res = await db.from("comment_reactions")
      .select("comment_id, user_id, reaction")
      .in("comment_id", comments.map((c) => c.id)).limit(2000);
    if (res.error && isMissingCommentUpgrade(res.error)) {
      commentReactionsAvailable = false;
    } else if (res.error) {
      throw res.error;
    } else {
      (res.data || []).forEach((r) => {
        if (!reactionInfo.has(r.comment_id)) {
          reactionInfo.set(r.comment_id, { counts: {}, mine: null });
        }
        const info = reactionInfo.get(r.comment_id);
        info.counts[r.reaction] = (info.counts[r.reaction] || 0) + 1;
        if (r.user_id === currentUser.id) info.mine = r.reaction;
      });
    }
  }

  const profiles = await fetchProfiles(comments.map((c) => c.author_id));
  const byId = new Map(comments.map((c) => [c.id, c]));
  const repliesByParent = new Map();
  const topLevel = [];
  comments.forEach((c) => {
    if (c.parent_id && byId.has(c.parent_id)) {
      if (!repliesByParent.has(c.parent_id)) repliesByParent.set(c.parent_id, []);
      repliesByParent.get(c.parent_id).push(c);
    } else {
      topLevel.push(c);
    }
  });

  // A highlighted reply must be visible, not collapsed away.
  if (highlightCommentId && byId.has(highlightCommentId)) {
    const hl = byId.get(highlightCommentId);
    if (hl.parent_id) expandedCommentThreads.add(hl.parent_id);
  }

  const threadHtml = (comment) => {
    const replies = repliesByParent.get(comment.id) || [];
    const expanded = expandedCommentThreads.has(comment.id);
    const visible = expanded || replies.length <= 3
      ? replies : replies.slice(0, 2);
    const hiddenCount = replies.length - visible.length;
    return `<div class="comment-thread" data-thread="${esc(comment.id)}">
      ${commentHtml(comment, profiles.get(comment.author_id),
                    reactionInfo.get(comment.id), false)}
      ${replies.length ? `<div class="comment-replies">
        ${visible.map((r) => commentHtml(r, profiles.get(r.author_id),
                                          reactionInfo.get(r.id), true)).join("")}
        ${hiddenCount ? `<button type="button" class="comment-action-btn view-replies-btn"
            data-action="toggle-replies" data-id="${esc(comment.id)}">
            ${icon("comment", "icon icon-xs")} View ${hiddenCount} more ${hiddenCount === 1 ? "reply" : "replies"}</button>`
          : replies.length > 3 ? `<button type="button" class="comment-action-btn view-replies-btn"
            data-action="toggle-replies" data-id="${esc(comment.id)}">Hide replies</button>` : ""}
      </div>` : ""}
      <div class="reply-composer-slot" id="reply-slot-${esc(comment.id)}"></div>
    </div>`;
  };

  box.innerHTML = `
    ${topLevel.map(threadHtml).join("") ||
      `<p class="post-meta">No comments yet. Be the first.</p>`}
    <form class="comment-form" data-post="${esc(postId)}">
      ${avatarHtml(currentProfile, "sm")}
      <label class="visually-hidden" for="comment-input-${esc(postId)}">Write a comment</label>
      <textarea id="comment-input-${esc(postId)}" class="auto-grow comment-input" rows="1"
        data-max-height="140" maxlength="2000"
        placeholder="Write a comment…" autocomplete="off" enterkeyhint="send"></textarea>
      <button type="submit" class="btn btn-small btn-primary">${icon("send", "icon icon-sm")} Comment</button>
    </form>`;

  if (highlightCommentId) {
    const el = box.querySelector(
      `[data-comment-id="${CSS.escape(highlightCommentId)}"]`);
    if (el) {
      el.classList.add("comment-highlight");
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      setTimeout(() => el.classList.remove("comment-highlight"), 2600);
    }
    highlightCommentId = "";
  }
}

function openShareModal(postId, originalVisibility) {
  const friendsOnly = originalVisibility === "friends";
  openModal(`<h2>Share this post</h2>
    <form id="share-form" data-post="${esc(postId)}">
      <div class="field">
        <label for="share-caption">Add your words (optional)</label>
        <textarea id="share-caption" class="auto-grow" data-max-height="200" maxlength="5000" rows="2"
          placeholder="Say something about this post…"></textarea>
      </div>
      <div class="field">
        <label for="share-visibility">Who can see your share?</label>
        <select id="share-visibility">
          ${friendsOnly ? "" : `<option value="everyone">Everyone on Mamar Tong</option>`}
          <option value="friends" ${friendsOnly ? "selected" : ""}>Friends only</option>
        </select>
        ${friendsOnly
          ? `<div class="hint">The original post is friends-only, so your share stays friends-only too.</div>`
          : ""}
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal-button>Cancel</button>
        <button type="submit" class="btn btn-primary">${icon("share", "icon icon-sm")} Share</button>
      </div>
    </form>`);
}

/* Edit your own post: same modal pattern as Share. The post is re-fetched
   so the editor always starts from the latest saved text/visibility.
   Row Level Security (posts_update) only allows the author to update. */
async function openEditPostModal(postId) {
  const { data: post, error } = await db
    .from("posts").select("*").eq("id", postId).single();
  if (error) throw error;
  if (!post || post.author_id !== currentUser.id) {
    toast("You can only edit your own posts.", true);
    return;
  }

  // A share of a friends-only original must stay friends-only (the database
  // trigger enforces this too) — don't even offer "Everyone" then.
  let friendsOnlyLocked = false;
  if (post.shared_post_id) {
    const { data: original } = await db
      .from("posts").select("visibility").eq("id", post.shared_post_id).single();
    friendsOnlyLocked = !original || original.visibility === "friends";
  }

  const isShared = Boolean(post.shared_post_id);
  const hasMedia = Boolean(post.media_path);
  openModal(`<h2>Edit post</h2>
    <form id="edit-post-form" data-post="${esc(post.id)}" data-shared="${isShared ? "1" : ""}" data-has-media="${hasMedia ? "1" : ""}">
      <div class="field">
        <label for="edit-post-content">${isShared ? "Your words about this share" : "Post"}</label>
        <textarea id="edit-post-content" class="auto-grow" data-max-height="260" maxlength="5000" rows="2"
          placeholder="${isShared ? "Say something about this post…" : "What's on your mind?"}">${esc(post.content)}</textarea>
      </div>
      ${hasMedia ? `${postMediaHtml(post)}
      <p class="hint">Your ${post.media_type === "video" ? "video" : "photo"} stays on this post. To change it, delete the post and post again.</p>` : ""}
      <div class="field">
        <label for="edit-post-visibility">Who can see this post?</label>
        <select id="edit-post-visibility">
          ${friendsOnlyLocked ? "" : `<option value="everyone" ${post.visibility === "everyone" ? "selected" : ""}>Everyone on Mamar Tong</option>`}
          <option value="friends" ${post.visibility === "friends" || friendsOnlyLocked ? "selected" : ""}>Friends only</option>
        </select>
        ${friendsOnlyLocked
          ? `<div class="hint">The original post is friends-only, so this share stays friends-only too.</div>`
          : ""}
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal-button>Cancel</button>
        <button type="submit" class="btn btn-primary">${icon("check", "icon icon-sm")} Save changes</button>
      </div>
    </form>`);
}

/* ---------------- Click actions ---------------- */

document.addEventListener("click", async (event) => {
  if (!event.target.closest(".react-wrap")) closePostReactionPickers();
  if (suppressReactClick && event.target.closest(".react-btn")) {
    suppressReactClick = false;
    return;
  }
  if (event.target.closest(".js-dark-toggle")) {
    toggleTheme();
    return;
  }
  if (event.target.closest(".js-active-toggle")) {
    toggleActiveStatus();
    return;
  }
  const menuButton = event.target.closest("#menu-button");
  if (menuButton) {
    const drawer = document.getElementById("menu-drawer");
    const backdrop = document.getElementById("drawer-backdrop");
    const opening = !drawer.classList.contains("open");
    closeMenus();
    if (opening) {
      drawer.classList.add("open");
      drawer.setAttribute("aria-hidden", "false");
      backdrop.hidden = false;
      menuButton.setAttribute("aria-expanded", "true");
      document.body.classList.add("drawer-open");
      const first = drawer.querySelector("a, button");
      if (first) first.focus();
    }
    return;
  }
  if (event.target.closest("#drawer-close") ||
      event.target.id === "drawer-backdrop") {
    closeMenus();
    return;
  }
  const userMenuButton = event.target.closest("#user-menu-button");
  if (userMenuButton) {
    const menu = document.getElementById("user-menu");
    const opening = menu.hidden;
    closeMenus();
    if (opening) {
      menu.hidden = false;
      userMenuButton.setAttribute("aria-expanded", "true");
    }
    return;
  }
  if (!event.target.closest(".user-menu-wrap")) {
    const menu = document.getElementById("user-menu");
    if (menu && !menu.hidden) closeMenus();
  }
  if (event.target.closest(".js-logout")) {
    closeMenus();
    await doLogout();
    return;
  }

  const closeBtn = event.target.closest("[data-close-modal-button]");
  if (closeBtn) { closeModal(); return; }
  if (event.target.classList && event.target.classList.contains("modal-backdrop")) {
    closeModal();
    return;
  }

  const authModeBtn = event.target.closest("[data-auth-mode]");
  if (authModeBtn) { renderAuth(authModeBtn.dataset.authMode); return; }

  const navBtn = event.target.closest("[data-nav]");
  if (navBtn && currentProfile) {
    event.preventDefault();
    closeMenus();
    navigate(navBtn.dataset.nav);
    return;
  }

  if (!event.target.closest("#message-reaction-picker") &&
      !event.target.closest('[data-action="message-react-picker"]')) {
    closeMessageReactionPicker();
  }

  const btn = event.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;
  const id = btn.dataset.id;

  try {
    switch (action) {
      case "forgot-password": {
        const emailInput = document.getElementById("login-identifier");
        const email = emailInput ? emailInput.value.trim() : "";
        if (!email) {
          toast("Type your email above first, then tap Forgot your password.", true);
          if (emailInput) emailInput.focus();
          break;
        }
        if (!email.includes("@")) {
          // A username was typed. Reset links go by email, and we never
          // reveal which email belongs to a username.
          toast("Password reset works by email — type your email address above (not your username), then tap Forgot your password.", true);
          if (emailInput) emailInput.focus();
          break;
        }
        const { error } = await db.auth.resetPasswordForEmail(email, {
          redirectTo: window.location.origin + window.location.pathname,
        });
        if (error) throw error;
        toast("Password reset email sent. Check your inbox.");
        break;
      }

      case "logout":
        await doLogout();
        break;

      case "retry-view":
        navigate(currentView, currentParams);
        break;

      case "open-profile":
        closeModal();
        navigate("profile", btn.dataset.username
          ? { username: btn.dataset.username } : { id });
        break;

      case "view-reactions":
        await openReactionsModal(id);
        break;

      case "reaction-tab": {
        const root = document.getElementById("modal-root");
        root.querySelector(".modal").innerHTML = reactionModalHtml(btn.dataset.tab || "all");
        const activeTab = root.querySelector(".reaction-tab.active");
        if (activeTab) activeTab.focus();
        break;
      }

      case "edit-profile":
        navigate("edit-profile");
        break;

      case "add-friend": {
        const { error } = await db.from("friendships").insert({
          requester_id: currentUser.id, addressee_id: id, status: "pending",
        });
        if (error) throw error;
        toast("Friend request sent.");
        navigate(currentView, currentParams);
        break;
      }

      case "accept-friend": {
        const { error } = await db.rpc("accept_friend_request", { from_user_id: id });
        if (error) throw error;
        toast("You are now friends.");
        navigate(currentView, currentParams);
        break;
      }

      case "decline-friend": {
        const { error } = await db.from("friendships").delete()
          .eq("requester_id", id).eq("addressee_id", currentUser.id);
        if (error) throw error;
        navigate(currentView, currentParams);
        break;
      }

      case "cancel-request": {
        const { error } = await db.from("friendships").delete()
          .eq("requester_id", currentUser.id).eq("addressee_id", id);
        if (error) throw error;
        navigate(currentView, currentParams);
        break;
      }

      case "unfriend": {
        const person = await fetchProfile(id);
        const ok = await confirmModal(
          "Unfriend?",
          `Remove ${person ? person.display_name : "this person"} from your friends?`,
          "Unfriend"
        );
        if (!ok) break;
        const { error } = await db.from("friendships").delete()
          .or(`and(requester_id.eq.${currentUser.id},addressee_id.eq.${id}),and(requester_id.eq.${id},addressee_id.eq.${currentUser.id})`);
        if (error) throw error;
        toast("Removed from your friends.");
        navigate(currentView, currentParams);
        break;
      }

      case "message-person": {
        closeModal();
        const { data: conversationId, error } = await db.rpc(
          "create_private_conversation", { other_user_id: id });
        if (error) throw error;
        navigate("chat", { id: conversationId });
        break;
      }

      case "react": {
        // Quick tap: Like, or remove your current reaction.
        const current = btn.dataset.myReaction || null;
        await setPostReaction(btn, id, current || "like");
        break;
      }

      case "react-pick": {
        const mainBtn = btn.closest(".react-wrap").querySelector(".react-btn");
        await setPostReaction(mainBtn, id, btn.dataset.reaction);
        break;
      }

      case "toggle-comments": {
        const box = document.getElementById(`comments-${id}`);
        if (!box) break;
        box.hidden = !box.hidden;
        if (!box.hidden) await loadComments(id);
        break;
      }

      case "delete-comment": {
        const thread = btn.closest(".comment-thread");
        const replyCount = thread
          ? thread.querySelectorAll(".comment-reply").length : 0;
        const isParent = btn.closest(".comment") &&
          !btn.closest(".comment").classList.contains("comment-reply");
        if (isParent && replyCount) {
          const ok = await confirmModal("Delete comment?",
            "Its replies will be deleted too.", "Delete");
          if (!ok) break;
        }
        const { error } = await db.from("comments").delete().eq("id", id);
        if (error) throw error;
        await loadComments(btn.dataset.post);
        break;
      }

      case "comment-react": {
        const current = btn.dataset.myReaction || null;
        await setCommentReaction(btn, id, current || "like");
        break;
      }

      case "comment-react-pick": {
        const mainBtn = btn.closest(".react-wrap").querySelector(".comment-react-btn");
        await setCommentReaction(mainBtn, id, btn.dataset.reaction);
        break;
      }

      case "view-comment-reactions":
        await openCommentReactionsModal(id);
        break;

      case "reply-comment": {
        if (!commentRepliesAvailable) { commentUpgradeToast("Comment replies"); break; }
        const parentId = btn.dataset.parent || id;
        expandedCommentThreads.add(parentId);
        const slot = document.getElementById(`reply-slot-${parentId}`);
        if (!slot) break;
        // If replies were collapsed, re-render expanded first.
        const thread = btn.closest(".comment-thread");
        if (thread && thread.querySelector(".view-replies-btn") &&
            !slot.innerHTML) {
          await loadComments(btn.dataset.post);
        }
        const freshSlot = document.getElementById(`reply-slot-${parentId}`);
        if (!freshSlot) break;
        freshSlot.innerHTML = replyComposerHtml(
          btn.dataset.post, parentId, btn.dataset.author,
          btn.dataset.username || "");
        const input = freshSlot.querySelector("textarea");
        if (input) {
          autoGrow(input);
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
          input.scrollIntoView({ block: "center", behavior: "smooth" });
        }
        break;
      }

      case "cancel-reply": {
        const slot = document.getElementById(`reply-slot-${btn.dataset.parent}`);
        if (slot) slot.innerHTML = "";
        break;
      }

      case "toggle-replies": {
        if (expandedCommentThreads.has(id)) expandedCommentThreads.delete(id);
        else expandedCommentThreads.add(id);
        const box = btn.closest(".comments");
        const postId = box ? box.id.replace("comments-", "") : "";
        if (postId) await loadComments(postId);
        break;
      }

      case "edit-comment": {
        const commentEl = btn.closest("[data-comment-id]");
        const slot = commentEl
          ? commentEl.querySelector(".comment-edit-slot") : null;
        const contentEl = commentEl
          ? commentEl.querySelector(".comment-content") : null;
        if (!slot || !contentEl) break;
        slot.innerHTML = `<form class="comment-form comment-edit-form"
            data-post="${esc(btn.dataset.post)}" data-id="${esc(id)}">
          <label class="visually-hidden" for="edit-comment-${esc(id)}">Edit comment</label>
          <textarea id="edit-comment-${esc(id)}" class="auto-grow comment-input"
            rows="1" data-max-height="140" maxlength="2000"
            autocomplete="off" enterkeyhint="send">${esc(contentEl.textContent)}</textarea>
          <button type="submit" class="btn btn-small btn-primary">${icon("check", "icon icon-xs")} Save</button>
          <button type="button" class="btn btn-small btn-ghost"
            data-action="cancel-edit-comment">Cancel</button>
        </form>`;
        const input = slot.querySelector("textarea");
        if (input) { autoGrow(input); input.focus(); }
        break;
      }

      case "cancel-edit-comment": {
        const slot = btn.closest(".comment-edit-slot");
        if (slot) slot.innerHTML = "";
        break;
      }

      case "report-comment":
        openReportModal({
          postId: id, userId: btn.dataset.author || "", label: "this comment",
        });
        break;

      case "share-post":
        openShareModal(id, btn.dataset.visibility);
        break;

      case "edit-post":
        await openEditPostModal(id);
        break;

      case "report-post":
        openReportModal({
          postId: id, userId: btn.dataset.author || "", label: "this post",
        });
        break;

      case "report-user":
        openReportModal({
          userId: id,
          label: btn.dataset.name ? btn.dataset.name : "this person",
        });
        break;

      case "admin-tab":
        adminTab = btn.dataset.tab || "overview";
        if (adminData && currentView === "admin") {
          viewEl.innerHTML = adminPageHtml();
        }
        break;

      case "admin-refresh":
        if (adminLoading) break;
        adminLoading = true;
        if (currentView === "admin" && !adminData) {
          viewEl.innerHTML = adminSkeletonHtml();
        }
        try {
          await loadAdminData();
          if (currentView === "admin") viewEl.innerHTML = adminPageHtml();
          toast("Admin dashboard refreshed.");
        } catch (error) {
          if (currentView === "admin" && !adminData) {
            viewEl.innerHTML = adminErrorHtml(error);
          } else {
            toast(friendlyError(error), true);
          }
        } finally {
          adminLoading = false;
        }
        break;

      case "admin-report-filter":
        adminReportFilter = btn.dataset.filter || "open";
        if (adminData && currentView === "admin") {
          viewEl.innerHTML = adminPageHtml();
        }
        break;

      case "admin-report-status": {
        const { error } = await db.rpc("admin_set_report_status", {
          report_id: id, new_status: btn.dataset.status,
        });
        if (error) throw error;
        toast(btn.dataset.status === "resolved"
          ? "Report resolved."
          : btn.dataset.status === "dismissed"
            ? "Report dismissed." : "Report reopened.");
        await loadAdminData();
        if (currentView === "admin") viewEl.innerHTML = adminPageHtml();
        break;
      }

      case "admin-game-delete": {
        const ok = await confirmModal("Delete this score?",
          `${btn.dataset.name || "Player"}'s score of ${btn.dataset.score || ""} ` +
          "will be removed from the all-time leaderboard.",
          "Delete");
        if (!ok) break;
        const { error } = await db.rpc("admin_delete_game_score", {
          score_id: id,
        });
        if (error) throw error;
        toast("Score deleted from the leaderboard.");
        await loadAdminData();
        if (currentView === "admin") viewEl.innerHTML = adminPageHtml();
        break;
      }

      case "admin-liar-delete": {
        const ok = await confirmModal("Delete this room?",
          `Room ${id} will be closed for everyone playing in it.`,
          "Delete");
        if (!ok) break;
        const { error } = await db.rpc("admin_delete_liar_room", {
          room_code: id,
        });
        if (error) throw error;
        toast("Room deleted.");
        await loadAdminData();
        if (currentView === "admin") viewEl.innerHTML = adminPageHtml();
        break;
      }

      case "delete-post": {
        const ok = await confirmModal("Delete post?",
          "This post, its comments and reactions will be deleted.", "Delete");
        if (!ok) break;
        const { error } = await db.from("posts").delete().eq("id", id);
        if (error) throw error;
        if (btn.dataset.mediaPath) {
          removeMediaObject("post-media", btn.dataset.mediaPath);
        }
        toast("Post deleted.");
        navigate(currentView, currentParams);
        break;
      }

      case "new-private-chat":
        await openNewPrivateChat();
        break;

      case "new-group-chat":
        await openNewGroupChat();
        break;

      case "open-conversation":
        event.preventDefault();
        navigate("chat", { id });
        break;

      case "open-add-member":
        await openAddGroupMember(id, (btn.dataset.members || "").split(",").filter(Boolean));
        break;

      case "add-group-member": {
        const { error } = await db.rpc("add_group_member", {
          conv_id: id, new_member_id: btn.dataset.member,
        });
        if (error) throw error;
        toast("Added to the group.");
        closeModal();
        navigate("chat", { id });
        break;
      }

      case "message-react-picker": {
        const bubble = btn.closest(".message-bubble-wrap") || btn;
        openMessageReactionPicker(id, bubble);
        break;
      }

      case "message-react":
        await toggleMessageReaction(id, btn.dataset.reaction);
        break;

      case "view-message-reactions":
        openMessageReactionsList(id);
        break;

      case "message-reply": {
        closeMessageReactionPicker();
        const message = findChatMessage(id);
        if (message) setReplyTo(message);
        break;
      }

      case "cancel-reply":
        setReplyTo(null);
        break;

      case "composer-media-attach": {
        const input = document.getElementById("composer-media-input");
        if (input) input.click();
        break;
      }

      case "composer-media-remove":
        setComposerMedia(null);
        break;

      case "chat-media-attach": {
        const input = document.getElementById("chat-media-input");
        if (input) input.click();
        break;
      }

      case "chat-media-remove":
        setChatMedia(null);
        break;

      case "open-lightbox":
        await openMediaLightbox(btn.dataset.bucket, btn.dataset.path,
          btn.dataset.type);
        break;

      case "voice-record-start":
        await startVoiceRecording();
        break;

      case "voice-record-cancel":
        stopVoiceRecording({ discard: true });
        break;

      case "voice-record-send":
        stopVoiceRecording({ send: true });
        break;

      case "voice-play": {
        const player = btn.closest("[data-voice-player]");
        const audio = player && player.querySelector(".voice-audio");
        if (audio) {
          if (!audio.src && audio.dataset.mediaPath) {
            try {
              audio.src = await signedMediaUrl("chat-media",
                audio.dataset.mediaPath);
              audio.dataset.mediaLoaded = "1";
            } catch (e) {
              toast("That voice message could not be loaded.", true);
              break;
            }
          }
          if (audio.paused) audio.play().catch(() => {});
          else audio.pause();
        }
        break;
      }

      case "voice-speed": {
        const player = btn.closest("[data-voice-player]");
        const audio = player && player.querySelector(".voice-audio");
        if (audio) {
          const speeds = [1, 1.5, 2];
          const next = speeds[(speeds.indexOf(audio.playbackRate) + 1) % speeds.length] || 1;
          audio.playbackRate = next;
          btn.textContent = `${next}×`;
        }
        break;
      }

      case "retry-media-message": {
        const stored = pendingMediaSends.get(id);
        const el = document.querySelector(
          `.message[data-message-id="${CSS.escape(id)}"]`);
        if (el) el.remove();
        pendingMediaSends.delete(id);
        if (stored) {
          if (stored.localUrl) URL.revokeObjectURL(stored.localUrl);
          await sendChatMessage(stored);
        }
        break;
      }

      case "remove-pending-message": {
        const stored = pendingMediaSends.get(id);
        if (stored && stored.localUrl) URL.revokeObjectURL(stored.localUrl);
        pendingMediaSends.delete(id);
        const el = document.querySelector(
          `.message[data-message-id="${CSS.escape(id)}"]`);
        if (el) el.remove();
        break;
      }

      case "jump-message": {
        const target = document.querySelector(
          `.message[data-message-id="${CSS.escape(id)}"]`);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
          target.classList.add("message-highlight");
          setTimeout(() => target.classList.remove("message-highlight"), 1600);
        } else {
          toast("That message is further up — scroll to find it.");
        }
        break;
      }

      case "open-chat-settings":
        openChatSettings();
        break;

      case "save-group-name": {
        const input = document.getElementById("group-settings-name");
        const name = input ? input.value.trim() : "";
        if (!name) { toast("Give the group a name.", true); break; }
        const { error } = await db.rpc("rename_group_conversation", {
          conv_id: currentConversation.id, group_name: name,
        });
        if (error) {
          if (isMissingChatUpgrade(error)) { chatUpgradeToast("Group renaming"); break; }
          throw error;
        }
        toast("Group name saved.");
        closeModal();
        await refreshOpenChat();
        break;
      }

      case "save-nickname": {
        const memberId = btn.dataset.member;
        const input = document.getElementById(`nickname-${memberId}`);
        const nickname = input ? input.value.trim() : "";
        const { error } = await db.rpc("set_member_nickname", {
          conv_id: currentConversation.id,
          member_id: memberId,
          nickname_text: nickname,
        });
        if (error) {
          if (isMissingChatUpgrade(error)) { chatUpgradeToast("Nicknames"); break; }
          throw error;
        }
        toast(nickname ? "Nickname saved." : "Nickname removed.");
        closeModal();
        await refreshOpenChat();
        break;
      }

      case "set-chat-theme": {
        const theme = btn.dataset.theme;
        if (!CHAT_THEME_KEYS.includes(theme)) break;
        const card = document.querySelector(".chat-card");
        const previous = currentConversation.theme;
        if (card) card.dataset.theme = theme;
        currentConversation.theme = theme;
        const { error } = await db.rpc("set_conversation_theme", {
          conv_id: currentConversation.id, theme_name: theme,
        });
        if (error) {
          currentConversation.theme = previous;
          if (card) card.dataset.theme = chatThemeKey(currentConversation);
          if (isMissingChatUpgrade(error)) { chatUpgradeToast("Chat themes"); break; }
          throw error;
        }
        toast("Chat theme changed for everyone.");
        openChatSettings();
        break;
      }

      case "remove-group-member": {
        const ok = await confirmModal(
          "Remove from group?",
          `Remove ${btn.dataset.name || "this person"} from the group? They will stop receiving its messages.`,
          "Remove"
        );
        if (!ok) break;
        const { error } = await db.rpc("remove_group_member", {
          conv_id: currentConversation.id, member_id: btn.dataset.member,
        });
        if (error) {
          if (isMissingChatUpgrade(error)) { chatUpgradeToast("Removing people"); break; }
          throw error;
        }
        toast("Removed from the group.");
        closeModal();
        await refreshOpenChat();
        break;
      }

      case "leave-conversation": {
        const isGroup = btn.dataset.group === "1";
        const ok = await confirmModal(
          isGroup ? "Leave group?" : "Leave chat?",
          isGroup
            ? "You will stop receiving messages from this group."
            : "This chat will disappear from your inbox. The other person keeps their copy.",
          "Leave"
        );
        if (!ok) break;
        closeModal();
        const { error } = await db.rpc("leave_conversation", { conv_id: id });
        if (error) throw error;
        toast("You left the conversation.");
        navigate("inbox");
        break;
      }

      case "mark-all-notifications": {
        const { error } = await db.rpc("mark_all_notifications_read");
        if (error) throw error;
        invalidateViewCache("notifications");
        refreshBadges(true);
        navigate("notifications");
        break;
      }

      case "open-notification": {
        await db.rpc("mark_notification_read", { notification_id: id });
        const type = btn.dataset.type;
        if (type === "message" && btn.dataset.conversation) {
          navigate("chat", { id: btn.dataset.conversation });
        } else if ((type === "comment" || type === "comment_reply" ||
                    type === "reaction" || type === "comment_reaction") &&
                   btn.dataset.post) {
          navigate("post", { id: btn.dataset.post,
                             comment: btn.dataset.comment || "" });
        } else if (type === "friend_request") {
          navigate("friends");
        } else if (btn.dataset.actor) {
          navigate("profile", { id: btn.dataset.actor });
        } else {
          navigate("notifications");
        }
        break;
      }

      case "pick-color": {
        const field = btn.dataset.field;
        const color = btn.dataset.color;
        document.getElementById(`edit-${field}-color`).value = color;
        document.getElementById(`${field}-color-name`).textContent = btn.dataset.colorName;
        btn.closest(".color-swatches").querySelectorAll(".swatch").forEach((s) => {
          const selected = s === btn;
          s.classList.toggle("selected", selected);
          s.setAttribute("aria-checked", String(selected));
        });
        refreshEditProfilePreviews();
        break;
      }

      case "pick-avatar-preset": {
        if (!editProfileState) break;
        editProfileState.mode = "preset";
        editProfileState.preset = btn.dataset.preset;
        refreshEditProfilePreviews();
        break;
      }

      case "pick-avatar-initials": {
        if (!editProfileState) break;
        editProfileState.mode = "initials";
        refreshEditProfilePreviews();
        break;
      }

      case "upload-avatar-photo": {
        const input = document.getElementById("profile-avatar-input");
        if (input) input.click();
        break;
      }

      case "upload-cover-photo": {
        const input = document.getElementById("profile-cover-input");
        if (input) input.click();
        break;
      }

      case "remove-avatar-photo": {
        if (!editProfileState) break;
        if (editProfileState.pendingAvatarUrl) {
          URL.revokeObjectURL(editProfileState.pendingAvatarUrl);
        }
        editProfileState.pendingAvatarFile = null;
        editProfileState.pendingAvatarUrl = "";
        editProfileState.mode = editProfileState.preset ? "preset" : "initials";
        refreshEditProfilePreviews();
        toast("Profile photo will be removed when you save.");
        break;
      }

      case "remove-cover-photo": {
        if (!editProfileState) break;
        if (editProfileState.pendingCoverUrl) {
          URL.revokeObjectURL(editProfileState.pendingCoverUrl);
        }
        editProfileState.pendingCoverFile = null;
        editProfileState.pendingCoverUrl = "";
        editProfileState.coverRemoved = true;
        refreshEditProfilePreviews();
        toast("Cover photo will be removed when you save.");
        break;
      }

      case "crop-confirm":
        await confirmProfileCrop();
        break;

      case "crop-cancel":
        closeProfileCrop();
        break;

      default:
        break;
    }
  } catch (error) {
    logError("app", error);
    toast(friendlyError(error), true);
  }
});

/* Post reaction picker: hover (desktop, CSS delay) or long-press. */
let suppressReactClick = false;
let reactPressTimer = null;
document.addEventListener("pointerdown", (event) => {
  const btn = event.target.closest ? event.target.closest(".react-btn") : null;
  if (!btn || event.pointerType === "mouse") return;
  clearTimeout(reactPressTimer);
  reactPressTimer = setTimeout(() => {
    const wrap = btn.closest(".react-wrap");
    closePostReactionPickers(wrap);
    wrap.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
    suppressReactClick = true;
    if (navigator.vibrate) navigator.vibrate(10);
  }, 450);
});
["pointerup", "pointercancel", "pointerleave"].forEach((name) =>
  document.addEventListener(name, () => clearTimeout(reactPressTimer)));
document.addEventListener("contextmenu", (event) => {
  if (event.target.closest && event.target.closest(".react-btn")) {
    event.preventDefault();
  }
});
window.addEventListener("scroll", () => closePostReactionPickers(),
  { passive: true, capture: true });

/* Swipe right to reply + long-press to react (touch), mirroring Messenger.
   Desktop gets hover action buttons on each bubble instead. Gestures work
   on text, photo, video and voice bubbles alike: a quick tap still does
   its normal job (photo lightbox, voice play/pause/speed, video controls)
   because the click is only suppressed after a long-press or a drag. */
let messageGesture = null;
let suppressMessageClickUntil = 0;
let suppressMessageClickId = "";

// After a long-press/swipe on a media or voice bubble, swallow the click
// that follows pointerup so the lightbox / play / speed does not also fire.
// Capture phase so native video-control clicks are stopped too. The
// reaction picker lives outside the bubble wrap, so its clicks pass.
document.addEventListener("click", (event) => {
  if (Date.now() > suppressMessageClickUntil) return;
  const wrap = event.target.closest
    ? event.target.closest(".message-bubble-wrap") : null;
  if (!wrap) return;
  const messageEl = wrap.closest(".message");
  if (messageEl && messageEl.dataset.messageId !== suppressMessageClickId) return;
  event.preventDefault();
  event.stopPropagation();
}, true);

document.addEventListener("contextmenu", (event) => {
  if (event.target.closest && event.target.closest(".message-bubble-wrap")) {
    event.preventDefault();
  }
});

document.addEventListener("pointerdown", (event) => {
  if (currentView !== "chat") return;
  const wrap = event.target.closest
    ? event.target.closest(".message-bubble-wrap") : null;
  if (!wrap) return;
  // Only genuinely separate controls opt out: hover action buttons, the
  // reaction pill, quoted-message jump, failed-send retry/remove, links
  // and form fields. Photo/voice buttons and the video surface take part
  // in gestures; taps on them still work via click suppression above.
  if (event.target.closest(
    ".message-actions, .message-reaction-pill, .message-quote, " +
    ".message-failed-bar, input, textarea, select, a[href]")) return;
  // Native video controls live in a strip along the bottom of the video;
  // leave that strip alone so scrubbing/play never becomes a swipe.
  const video = event.target.closest ? event.target.closest("video") : null;
  if (video && video.getBoundingClientRect) {
    const rect = video.getBoundingClientRect();
    if (event.clientY >= rect.bottom - 52) return;
  }
  const messageEl = wrap.closest(".message");
  if (!messageEl || messageEl.classList.contains("pending-message")) return;
  const message = findChatMessage(messageEl.dataset.messageId);
  if (!message) return;
  messageGesture = {
    pointerId: event.pointerId,
    message,
    wrap,
    messageEl,
    startX: event.clientX,
    startY: event.clientY,
    dx: 0,
    dy: 0,
    longPressed: false,
    timer: setTimeout(() => {
      if (!messageGesture || messageGesture.message !== message) return;
      if (Math.abs(messageGesture.dx) > 10 || Math.abs(messageGesture.dy) > 10) return;
      messageGesture.longPressed = true;
      if (navigator.vibrate) navigator.vibrate(10);
      openMessageReactionPicker(message.id, wrap);
    }, 480),
  };
});

document.addEventListener("pointermove", (event) => {
  const gesture = messageGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  gesture.dx = event.clientX - gesture.startX;
  gesture.dy = event.clientY - gesture.startY;
  if (Math.abs(gesture.dx) > 10 || Math.abs(gesture.dy) > 10) {
    clearTimeout(gesture.timer);
  }
  // Horizontal swipe: drag the bubble right and reveal the reply icon.
  if (gesture.dx > 0 && Math.abs(gesture.dy) < Math.max(42, gesture.dx)) {
    const shift = Math.min(gesture.dx, 84);
    gesture.wrap.style.transform = `translateX(${shift}px)`;
    gesture.wrap.style.transition = "none";
    gesture.messageEl.style.setProperty(
      "--swipe-progress", String(Math.min(1, gesture.dx / 56)));
    gesture.messageEl.classList.add("swiping");
  } else if (gesture.wrap.style.transform) {
    // Dragged back / turned vertical (scroll): snap back, no reply.
    gesture.wrap.style.transform = "";
    gesture.messageEl.style.removeProperty("--swipe-progress");
    gesture.messageEl.classList.remove("swiping");
  }
});

function endMessageGesture(event, cancelled = false) {
  const gesture = messageGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  clearTimeout(gesture.timer);
  messageGesture = null;
  gesture.wrap.style.transition = "transform 0.18s ease";
  gesture.wrap.style.transform = "";
  gesture.messageEl.classList.remove("swiping");
  gesture.messageEl.style.removeProperty("--swipe-progress");
  // A long-press or any real drag is not a tap: stop the trailing click
  // from opening the lightbox or toggling voice/video playback.
  if (gesture.longPressed ||
      Math.abs(gesture.dx) > 10 || Math.abs(gesture.dy) > 10) {
    suppressMessageClickId = gesture.message.id;
    suppressMessageClickUntil = Date.now() + 500;
  }
  if (!cancelled && !gesture.longPressed &&
      swipeReplyTriggered(gesture.dx, gesture.dy)) {
    if (navigator.vibrate) navigator.vibrate(10);
    setReplyTo(gesture.message);
  }
}
document.addEventListener("pointerup", (event) => endMessageGesture(event));
document.addEventListener("pointercancel", (event) => endMessageGesture(event, true));

document.addEventListener("input", (event) => {
  const el = event.target;
  if (!el.matches) return;
  if (el.matches("textarea.auto-grow")) autoGrow(el);
  if (el.id === "crop-zoom" && profileCrop) {
    profileCrop.zoom = Number(el.value) || 1;
    applyProfileCropTransform();
  }
  if (el.id === "chat-input") updateChatSendState();
  if (el.id === "admin-user-search") {
    adminUserQuery = el.value;
    const list = document.getElementById("admin-users-list");
    if (list && adminData) {
      list.innerHTML = adminUserRowsHtml(adminData.users);
      const summary = document.getElementById("admin-users-summary");
      if (summary) {
        summary.textContent =
          `Showing ${adminNumber(adminFilteredUsers(adminData.users).length)} of ` +
          `${adminNumber(adminData.users.length)} loaded users.`;
      }
    }
  }
  if (el.id === "inbox-search") {
    const query = el.value;
    const panel = el.closest(".inbox-panel");
    const list = document.getElementById("inbox-conversation-list");
    if (list) {
      list.innerHTML = conversationRowsHtml(
        filterConversations(currentConversations, query),
        panel ? panel.dataset.activeConversation : "", query.trim());
    }
    const seq = ++inboxSearchSeq;
    clearTimeout(inboxSearchTimer);
    inboxSearchTimer = setTimeout(() => {
      searchInboxPeople(query, seq).catch(() => {});
    }, 250);
  }
});

document.addEventListener("change", async (event) => {
  const el = event.target;
  if (el && (el.id === "profile-avatar-input" || el.id === "profile-cover-input")) {
    const file = el.files && el.files[0];
    el.value = "";
    if (file) {
      await openProfileCrop(
        el.id === "profile-avatar-input" ? "avatar" : "cover", file);
    }
    return;
  }
  if (el && (el.id === "composer-media-input" || el.id === "chat-media-input")) {
    const file = el.files && el.files[0];
    el.value = "";
    if (!file) return;
    try {
      const prepared = await prepareMediaFile(
        file, el.id === "chat-media-input");
      let duration = null;
      if (prepared.type === "audio") {
        duration = await audioFileDuration(prepared.file).catch(() => null);
      }
      if (el.id === "composer-media-input") setComposerMedia(prepared);
      else setChatMedia({ ...prepared, duration });
    } catch (error) {
      toast(error.message || "That file could not be attached.", true);
    }
    return;
  }
  if (el && el.id === "admin-user-sort") {
    adminUserSort = el.value || "newest";
    const list = document.getElementById("admin-users-list");
    if (list && adminData) list.innerHTML = adminUserRowsHtml(adminData.users);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeMenus();
    closeModal();
    closeMessageReactionPicker();
    closePostReactionPickers();
    return;
  }
  const el = event.target;
  if (event.key === "Enter" && !event.shiftKey && el.matches &&
      el.matches("#chat-input, .comment-input")) {
    event.preventDefault();
    const form = el.closest("form");
    if (form) form.requestSubmit();
  }
});


/* Log in with a username. Supabase Auth only accepts email + password, and
   looking up a username's email in the browser would leak everyone's email
   address, so the lookup happens inside the "username-login" Edge Function
   (supabase/functions/username-login), which returns only a session. */
async function signInWithUsername(username, password) {
  let response;
  try {
    response = await fetch(
      `${CONFIG.SUPABASE_URL}/functions/v1/username-login`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: CONFIG.SUPABASE_ANON_KEY,
          Authorization: `Bearer ${CONFIG.SUPABASE_ANON_KEY}`,
        },
        body: JSON.stringify({ username, password }),
      });
  } catch {
    throw new Error(
      "Could not reach the login service. Check your connection, or log in with your email.");
  }

  const data = await response.json().catch(() => null);

  if (response.status === 404) {
    // The Edge Function has not been deployed yet (see README Part A2).
    throw new Error(
      "Username login is not set up yet — log in with your email for now.");
  }
  if (data && data.error === "email_not_confirmed") {
    throw new Error("Email not confirmed");
  }
  if (!response.ok || !data || !data.access_token || !data.refresh_token) {
    if (data && data.error === "too_many_attempts") {
      throw new Error(data.message);
    }
    if (data && data.error === "server_error") {
      throw new Error(data.message);
    }
    // Same message for unknown username and wrong password.
    throw new Error("Username or password is not correct.");
  }

  const { error } = await db.auth.setSession({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
  });
  if (error) throw error;
  // handleSession runs via onAuthStateChange.
}

/* ---------------- Offline outbox ----------------
   Messages / posts / comments / reactions composed offline (or hit by a
   network failure) are stored in IndexedDB via js/offline.js and sent
   in order when the internet returns. Temp ids are mapped to real ids
   so replies, comments and reactions on queued items still land. */

let outboxFlushing = false;
let offlineSessionOnly = false; // restored from cache, no live auth yet

async function queueOutboxItem(kind, payload, extra = {}) {
  const api = offlineApi();
  if (!api || !currentUser) throw new Error("Offline queue unavailable");
  const item = {
    id: api.tempId(kind),
    kind,
    userId: currentUser.id,
    payload,
    ...extra,
  };
  await api.outboxAdd(item);
  return item;
}

async function flushOutbox() {
  const api = offlineApi();
  if (!api || !db || !currentUser || offlineSessionOnly || outboxFlushing) return;
  if (isOfflineNow()) return;
  outboxFlushing = true;
  let sentAny = false;
  try {
    let items = await api.outboxList(currentUser.id);
    for (const item of items) {
      if (isOfflineNow()) break;
      const idMap = api.idMapGet();
      if (api.hasUnresolvedTemp(item.payload, idMap)) continue; // wait for parent
      const payload = api.resolveIds(item.payload, idMap);
      try {
        let realId = null;
        if (item.kind === "message") {
          const row = { ...payload };
          if (item.blob) {
            const file = new File([item.blob], item.fileName || "media",
              { type: item.blob.type || "application/octet-stream" });
            row.media_path =
              `${row.conversation_id}/${currentUser.id}/${randomMediaFileName(file)}`;
            row.media_type = item.mediaType;
            if (item.mediaType === "audio" && item.duration) {
              row.media_duration_seconds = Math.round(item.duration * 10) / 10;
            }
            await uploadMediaFile("chat-media", row.media_path, file);
          }
          const { data, error } = await db.from("messages")
            .insert(row).select("id").single();
          if (error) throw error;
          realId = data.id;
        } else if (item.kind === "post") {
          const row = { ...payload };
          if (item.blob) {
            const file = new File([item.blob], item.fileName || "media",
              { type: item.blob.type || "application/octet-stream" });
            row.media_path = `${currentUser.id}/${randomMediaFileName(file)}`;
            row.media_type = item.mediaType;
            await uploadMediaFile("post-media", row.media_path, file);
          }
          const { data, error } = await db.from("posts")
            .insert(row).select("id").single();
          if (error) throw error;
          realId = data.id;
        } else if (item.kind === "comment") {
          const { data, error } = await db.from("comments")
            .insert(payload).select("id").single();
          if (error) throw error;
          realId = data.id;
        } else if (item.kind === "post-reaction") {
          if (!payload.reaction) {
            const { error } = await db.from("reactions").delete()
              .eq("post_id", payload.post_id).eq("user_id", currentUser.id);
            if (error) throw error;
          } else {
            const { error } = await db.from("reactions").upsert(
              { post_id: payload.post_id, user_id: currentUser.id,
                reaction: payload.reaction },
              { onConflict: "post_id,user_id" });
            if (error) throw error;
          }
        } else if (item.kind === "comment-reaction") {
          if (!payload.reaction) {
            const { error } = await db.from("comment_reactions").delete()
              .eq("comment_id", payload.comment_id).eq("user_id", currentUser.id);
            if (error) throw error;
          } else {
            const { error } = await db.from("comment_reactions").upsert(
              { comment_id: payload.comment_id, user_id: currentUser.id,
                reaction: payload.reaction },
              { onConflict: "comment_id,user_id" });
            if (error) throw error;
          }
        } else if (item.kind === "message-reaction") {
          if (!payload.reaction) {
            const { error } = await db.from("message_reactions").delete()
              .eq("message_id", payload.message_id).eq("user_id", currentUser.id);
            if (error) throw error;
          } else {
            const { error } = await db.from("message_reactions").upsert(
              { message_id: payload.message_id, user_id: currentUser.id,
                reaction: payload.reaction },
              { onConflict: "message_id,user_id" });
            if (error) throw error;
          }
        }
        if (item.tempId && realId) api.idMapSet(item.tempId, realId);
        await api.outboxRemove(item.id);
        sentAny = true;
      } catch (error) {
        if (isNetworkError(error)) break; // still offline: keep order, retry later
        // Permanent failure (deleted parent, permission, validation):
        // drop it honestly instead of blocking the queue forever.
        logError("outbox", error);
        await api.outboxRemove(item.id);
        toast(`A queued ${item.kind} could not be sent and was removed.`, true);
      }
    }
  } finally {
    outboxFlushing = false;
    const api2 = offlineApi();
    if (api2) api2.refreshQueueCount();
  }
  if (sentAny) {
    toast("✅ Queued items sent.");
    if (currentView === "chat" && currentParams.id) {
      chatRenderSignature = "";
      loadChatMessages(currentParams.id, currentChatIsGroup,
        { force: true, scrollToLatest: true }).catch(() => {});
    } else if (currentView === "home" || currentView === "inbox") {
      navigate(currentView, currentParams);
    }
    refreshBadges(true);
  }
}

window.addEventListener("mt-online", () => {
  toast("✅ Back online — sending queued items…");
  if (offlineSessionOnly && db) {
    db.auth.getSession()
      .then(({ data }) => handleSession(data.session))
      .catch(() => {});
  } else {
    flushOutbox().catch(() => {});
    refreshBadges(true);
  }
});
setInterval(() => { flushOutbox().catch(() => {}); }, 30000);

/* ---------------- Form submissions ---------------- */

document.addEventListener("submit", async (event) => {
  const form = event.target;
  const submitBtn = form.querySelector('button[type="submit"]');
  const setBusy = (busy) => { if (submitBtn) submitBtn.disabled = busy; };

  try {
    if (form.id === "login-form") {
      event.preventDefault();
      setBusy(true);
      const identifier =
        document.getElementById("login-identifier").value.trim();
      const password = document.getElementById("login-password").value;
      if (identifier.includes("@")) {
        const { error } = await db.auth.signInWithPassword({
          email: identifier, password,
        });
        if (error) throw error;
      } else {
        const username = identifier.replace(/^@/, "").toLowerCase();
        if (!/^[a-z0-9_]{3,30}$/.test(username)) {
          throw new Error("Username or password is not correct.");
        }
        await signInWithUsername(username, password);
      }
      // handleSession runs via onAuthStateChange.
    }

    else if (form.id === "signup-form") {
      event.preventDefault();
      setBusy(true);
      const displayName = document.getElementById("signup-name").value.trim();
      const username = document.getElementById("signup-username").value.trim().toLowerCase();
      const email = document.getElementById("signup-email").value.trim();
      const password = document.getElementById("signup-password").value;

      const { data: available, error: checkError } = await db.rpc(
        "username_available", { candidate: username });
      if (checkError) throw checkError;
      if (!available) {
        renderAuth("signup", "That username is already taken. Try another one.");
        return;
      }

      const { data, error } = await db.auth.signUp({
        email,
        password,
        options: { data: { display_name: displayName, username } },
      });
      if (error) throw error;
      if (!data.session) {
        renderAuth("login", "",
          "Account created! Check your email and tap the confirmation link, then log in here.");
      }
      // If a session came back, handleSession takes over.
    }

    else if (form.id === "reset-password-form") {
      event.preventDefault();
      setBusy(true);
      const password = document.getElementById("reset-password").value;
      const { error } = await db.auth.updateUser({ password });
      if (error) throw error;
      passwordRecovery = false;
      toast("Password updated. Welcome back!");
      const { data } = await db.auth.getSession();
      await handleSession(data.session);
    }

    else if (form.id === "setup-profile-form") {
      event.preventDefault();
      setBusy(true);
      const displayName = document.getElementById("setup-name").value.trim();
      const username = document.getElementById("setup-username").value.trim().toLowerCase();
      const hometown = document.getElementById("setup-hometown").value.trim();
      const { data: available, error: checkError } = await db.rpc(
        "username_available", { candidate: username });
      if (checkError) throw checkError;
      if (!available) {
        renderSetupProfile("That username is already taken. Try another one.");
        return;
      }
      const { error } = await db.from("profiles").insert({
        id: currentUser.id,
        username,
        display_name: displayName,
        hometown,
      });
      if (error) throw error;
      const { data } = await db.auth.getSession();
      await handleSession(data.session);
    }

    else if (form.id === "composer-form") {
      event.preventDefault();
      const content = document.getElementById("composer-text").value.trim();
      const visibility = document.getElementById("composer-visibility").value;
      if (!content && !composerMedia) {
        toast("Write something, or add a photo or video first.", true);
        return;
      }
      if (isOfflineNow() || offlineSessionOnly) {
        const item = await queueOutboxItem("post",
          { author_id: currentUser.id, content, visibility }, {
            tempId: offlineApi().tempId("post"),
            blob: composerMedia ? composerMedia.file : null,
            fileName: composerMedia ? composerMedia.file.name : null,
            mediaType: composerMedia ? composerMedia.type : null,
          });
        resetTextBox(document.getElementById("composer-text"));
        setComposerMedia(null);
        const feed = document.getElementById("feed");
        if (feed) feed.insertAdjacentHTML("afterbegin",
          `<section class="card queued-post" data-post-card="${esc(item.tempId)}">
             <p class="post-meta">⏳ Pending — will post when internet returns</p>
             <p>${esc(content)}</p></section>`);
        toast("📴 Offline — post queued. It will post when internet returns.");
        return;
      }
      setBusy(true);
      const submitBtnEl = document.getElementById("composer-submit");
      const progress = document.querySelector(
        "#composer-media-preview .media-upload-progress");
      let uploadedPath = "";
      try {
        const payload = { author_id: currentUser.id, content, visibility };
        if (composerMedia) {
          if (submitBtnEl) submitBtnEl.textContent = "Uploading…";
          if (progress) progress.hidden = false;
          uploadedPath =
            `${currentUser.id}/${randomMediaFileName(composerMedia.file)}`;
          await uploadMediaFile("post-media", uploadedPath, composerMedia.file);
          payload.media_path = uploadedPath;
          payload.media_type = composerMedia.type;
        }
        if (submitBtnEl) submitBtnEl.textContent = "Posting…";
        const { error } = await db.from("posts").insert(payload);
        if (error) throw error;
      } catch (error) {
        if (uploadedPath) removeMediaObject("post-media", uploadedPath);
        if (progress) progress.hidden = true;
        setBusy(false);
        if (submitBtnEl) {
          submitBtnEl.innerHTML = `${icon("send", "icon icon-sm")} Post`;
        }
        if (composerMedia && isMissingMedia(error)) {
          mediaToast();
          return;
        }
        if (isNetworkError(error)) {
          await queueOutboxItem("post",
            { author_id: currentUser.id, content, visibility }, {
              tempId: offlineApi().tempId("post"),
              blob: composerMedia ? composerMedia.file : null,
              fileName: composerMedia ? composerMedia.file.name : null,
              mediaType: composerMedia ? composerMedia.type : null,
            });
          resetTextBox(document.getElementById("composer-text"));
          setComposerMedia(null);
          toast("📴 Connection lost — post queued, will send when internet returns.");
          return;
        }
        throw error;
      }
      resetTextBox(document.getElementById("composer-text"));
      setComposerMedia(null);
      toast("Posted.");
      navigate("home");
    }

    else if (form.classList.contains("comment-edit-form")) {
      event.preventDefault();
      const postId = form.dataset.post;
      const input = form.querySelector("textarea");
      const content = input.value.trim();
      if (!content) return;
      setBusy(true);
      const { error } = await db.from("comments")
        .update({ content }).eq("id", form.dataset.id);
      if (error) {
        if (isMissingCommentUpgrade(error) ||
            /permission denied|row-level security/i.test(error.message || "")) {
          commentUpgradeToast("Editing comments");
          return;
        }
        throw error;
      }
      toast("Comment updated.");
      await loadComments(postId);
    }

    else if (form.classList.contains("comment-form")) {
      event.preventDefault();
      const postId = form.dataset.post;
      const input = form.querySelector("textarea");
      const content = input.value.trim();
      if (!content) return;
      const isReply = form.classList.contains("comment-reply-form");
      setBusy(true);
      const payload = { post_id: postId, author_id: currentUser.id, content };
      if (isReply) {
        payload.parent_id = form.dataset.parent;
        if (form.dataset.replyTo) payload.reply_to_user_id = form.dataset.replyTo;
        expandedCommentThreads.add(form.dataset.parent);
      }
      if (isOfflineNow() || offlineSessionOnly) {
        await queueOutboxItem("comment", payload,
          { tempId: offlineApi().tempId("comment") });
        input.value = "";
        toast("📴 Offline — comment queued. It will post when internet returns.");
        return;
      }
      const { error } = await db.from("comments").insert(payload);
      if (error) {
        if (isNetworkError(error)) {
          await queueOutboxItem("comment", payload,
            { tempId: offlineApi().tempId("comment") });
          input.value = "";
          toast("📴 Connection lost — comment queued.");
          return;
        }
        if (isReply && isMissingCommentUpgrade(error)) {
          commentRepliesAvailable = false;
          commentReactionsAvailable = false;
          commentUpgradeToast("Comment replies");
          await loadComments(postId);
          return;
        }
        throw error;
      }
      await loadComments(postId);
    }

    else if (form.id === "share-form") {
      event.preventDefault();
      setBusy(true);
      const content = document.getElementById("share-caption").value.trim();
      const visibility = document.getElementById("share-visibility").value;
      if (isOfflineNow() || offlineSessionOnly) {
        await queueOutboxItem("post", {
          author_id: currentUser.id, content, visibility,
          shared_post_id: form.dataset.post,
        }, { tempId: offlineApi().tempId("post") });
        closeModal();
        toast("📴 Offline — share queued. It will post when internet returns.");
        return;
      }
      const { error } = await db.from("posts").insert({
        author_id: currentUser.id,
        content,
        visibility,
        shared_post_id: form.dataset.post,
      });
      if (error) throw error;
      closeModal();
      toast("Shared to your feed.");
      navigate("home");
    }

    else if (form.id === "edit-post-form") {
      event.preventDefault();
      const content = document.getElementById("edit-post-content").value.trim();
      const visibility = document.getElementById("edit-post-visibility").value;
      const isShared = form.dataset.shared === "1";
      const hasMedia = form.dataset.hasMedia === "1";
      if (!content && !isShared && !hasMedia) {
        toast("Your post can't be empty. Write something, or delete the post instead.", true);
        return;
      }
      if (form.dataset.saving === "1") return;
      form.dataset.saving = "1";
      setBusy(true);
      const { error } = await db.from("posts")
        .update({ content, visibility })
        .eq("id", form.dataset.post);
      if (error) throw error;
      closeModal();
      toast("Post updated.");
      navigate(currentView, currentParams);
    }

    else if (form.id === "search-form") {
      event.preventDefault();
      const q = document.getElementById("search-input").value.trim();
      navigate("search", { q });
    }

    else if (form.id === "group-form") {
      event.preventDefault();
      setBusy(true);
      const name = document.getElementById("group-name").value.trim();
      const memberIds = [...form.querySelectorAll('input[name="group-member"]:checked')]
        .map((input) => input.value);
      if (!memberIds.length) {
        toast("Add at least one person to the group.", true);
        setBusy(false);
        return;
      }
      const { data: conversationId, error } = await db.rpc("create_group_conversation", {
        group_name: name, member_ids: memberIds,
      });
      if (error) throw error;
      closeModal();
      toast("Group created.");
      navigate("chat", { id: conversationId });
    }

    else if (form.id === "chat-form") {
      event.preventDefault();
      const input = document.getElementById("chat-input");
      const content = input.value.trim();
      const media = chatMedia;
      if (!content && !media) return;
      const conversationId = form.dataset.conversation;
      const replyTo = replyingTo && replyingTo.conversation_id === conversationId
        ? replyingTo : null;
      resetTextBox(input);
      setReplyTo(null);
      if (media) setChatMedia(null);
      updateChatSendState();
      input.focus();
      const result = await sendChatMessage({
        conversationId,
        content,
        file: media ? media.file : null,
        mediaType: media ? media.type : null,
        duration: media ? media.duration : null,
        replyTo,
      });
      if (!result.ok && !media) {
        // Plain text failed: put it back so nothing is lost.
        input.value = content;
        autoGrow(input);
        if (replyTo) setReplyTo(replyTo);
        updateChatSendState();
        if (replyTo && isMissingChatUpgrade(result.error)) {
          chatUpgradeToast("Swipe to reply");
          return;
        }
        throw result.error;
      }
      // Failed media stays visible in the chat with Retry / Remove.
    }

    else if (form.id === "report-form") {
      event.preventDefault();
      setBusy(true);
      const category = document.getElementById("report-reason").value;
      const details = document.getElementById("report-details").value.trim();
      const reason = details ? `${category} — ${details}` : category;
      const { error } = await db.from("reports").insert({
        reporter_id: currentUser.id,
        reported_post_id: form.dataset.post || null,
        reported_user_id: form.dataset.user || null,
        reason: reason.slice(0, 1000),
      });
      if (error) {
        const msg = error.message || "";
        if (/duplicate key|unique/i.test(msg)) {
          closeModal();
          toast("You already reported this — the admin can see it. Thank you.");
          return;
        }
        if (/relation .*reports.* does not exist|schema cache|Could not find the table/i.test(msg)) {
          closeModal();
          toast("Reporting is not set up yet — please tell the admin directly.", true);
          return;
        }
        throw error;
      }
      closeModal();
      toast("Report sent. Thank you.");
    }

    else if (form.id === "edit-profile-form") {
      event.preventDefault();
      setBusy(true);
      const username = document.getElementById("edit-username").value.trim().toLowerCase();
      if (username !== currentProfile.username) {
        const { data: available, error: checkError } = await db.rpc(
          "username_available", { candidate: username });
        if (checkError) throw checkError;
        if (!available) {
          toast("That username is already taken. Try another one.", true);
          setBusy(false);
          return;
        }
      }
      const baseUpdates = {
        display_name: document.getElementById("edit-name").value.trim(),
        username,
        bio: document.getElementById("edit-bio").value.trim(),
        hometown: document.getElementById("edit-hometown").value.trim(),
        avatar_color: document.getElementById("edit-avatar-color").value,
        cover_color: document.getElementById("edit-cover-color").value,
      };
      const state = editProfileState || initEditProfileState();
      const oldAvatarPath = currentProfile.avatar_path || null;
      const oldCoverPath = currentProfile.cover_path || null;
      const mediaChanged = Boolean(
        state.pendingAvatarFile || state.pendingCoverFile ||
        state.coverRemoved ||
        (state.mode === "photo") !== Boolean(oldAvatarPath) ||
        (state.mode === "preset" ? state.preset : null) !==
          (currentProfile.avatar_preset || null) ||
        (state.mode !== "photo" && oldAvatarPath));
      let uploadedAvatarPath = null;
      let uploadedCoverPath = null;
      let mediaUnavailable = false;
      const saveProfile = async (updates) => {
        const { data, error } = await db.from("profiles")
          .update(updates).eq("id", currentUser.id).select(PROFILE_COLUMNS).single();
        if (error) throw error;
        return data;
      };
      let data = null;
      if (mediaChanged) {
        try {
          if (state.pendingAvatarFile) {
            uploadedAvatarPath =
              `${currentUser.id}/avatar-${randomMediaFileName(state.pendingAvatarFile)}`;
            await uploadMediaFile(
              "profile-media", uploadedAvatarPath, state.pendingAvatarFile);
          }
          if (state.pendingCoverFile) {
            uploadedCoverPath =
              `${currentUser.id}/cover-${randomMediaFileName(state.pendingCoverFile)}`;
            await uploadMediaFile(
              "profile-media", uploadedCoverPath, state.pendingCoverFile);
          }
          const mediaUpdates = {
            avatar_path: state.mode === "photo"
              ? (uploadedAvatarPath || oldAvatarPath) : null,
            avatar_preset: state.mode === "preset" ? state.preset : null,
            cover_path: state.coverRemoved
              ? null : (uploadedCoverPath || oldCoverPath),
          };
          data = await saveProfile({ ...baseUpdates, ...mediaUpdates });
        } catch (error) {
          // Clean up anything uploaded for a save that did not land.
          if (uploadedAvatarPath) {
            await removeMediaObject("profile-media", uploadedAvatarPath);
          }
          if (uploadedCoverPath) {
            await removeMediaObject("profile-media", uploadedCoverPath);
          }
          if (!isMissingProfileMedia(error)) throw error;
          // Pre-migration: still save name/bio/colors, keep the edits.
          mediaUnavailable = true;
          data = await saveProfile(baseUpdates);
        }
      } else {
        data = await saveProfile(baseUpdates);
      }
      if (!mediaUnavailable) {
        // Best-effort cleanup of replaced / removed files.
        if (oldAvatarPath && data.avatar_path !== oldAvatarPath) {
          await removeMediaObject("profile-media", oldAvatarPath);
        }
        if (oldCoverPath && data.cover_path !== oldCoverPath) {
          await removeMediaObject("profile-media", oldCoverPath);
        }
      }
      currentProfile = data;
      profileCache.set(data.id, data);
      editProfileState = null;
      updateShellProfile();
      if (mediaUnavailable) profileMediaToast();
      toast(mediaUnavailable
        ? "Profile saved (picture/cover options are not set up yet)."
        : "Profile saved.");
      navigate("profile");
    }
  } catch (error) {
    logError("app", error);
    setBusy(false);
    if (form.id === "edit-post-form") delete form.dataset.saving;
    if (form.id === "login-form") {
      renderAuth("login", friendlyError(error));
    } else if (form.id === "signup-form") {
      renderAuth("signup", friendlyError(error));
    } else if (form.id === "setup-profile-form") {
      renderSetupProfile(friendlyError(error));
    } else if (form.id === "reset-password-form") {
      renderResetPassword(friendlyError(error));
    } else {
      toast(friendlyError(error), true);
    }
  }
});

/* ---------------- Go ---------------- */

init().catch((error) => {
  logError("app", error);
  renderAuth("login", friendlyError(error));
});
