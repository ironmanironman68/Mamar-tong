/* Mamar Tong offline layer.
   - Registers the service worker (app shell cached atomically, versioned).
   - Install banner + honest offline pill (অফলাইন).
   - Per-user local cache (profile / view HTML) in localStorage and an
     outbox queue in IndexedDB (messages/posts/comments/reactions composed
     offline, incl. media blobs) that the app flushes in order when the
     internet returns. Nothing here stores passwords. All cached data is
     keyed by user id and cleared on logout.
   Loaded before js/app.js; app.js talks to window.MTOffline. */
(function (global) {
  "use strict";

  var VERSION = "20261231-offline";
  var PREFIX = "mt-offline:v1:";
  var userId = null;
  var queueCount = 0;
  var deferredInstall = null;

  /* ---------- pure helpers (unit-tested in Node) ---------- */
  function isNetworkError(error) {
    if (!error) return false;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
    var msg = String((error && error.message) || error || "").toLowerCase();
    return /failed to fetch|networkerror|network request failed|load failed|fetch failed|err_internet|err_network|err_connection|timeout|timed out|aborterror|the operation was aborted/.test(msg);
  }
  function sortQueue(items) {
    return (items || []).slice().sort(function (a, b) {
      return (a.createdAt - b.createdAt) || String(a.id).localeCompare(String(b.id));
    });
  }
  /* Replace temp ids (queued post/message/comment) with real ids once the
     original has been sent, so replies/comments/reactions still land. */
  function resolveIds(value, idMap) {
    if (typeof value === "string") return idMap[value] || value;
    if (Array.isArray(value)) return value.map(function (v) { return resolveIds(v, idMap); });
    if (value && typeof value === "object" && !(typeof Blob !== "undefined" && value instanceof Blob)) {
      var out = {};
      Object.keys(value).forEach(function (k) { out[k] = resolveIds(value[k], idMap); });
      return out;
    }
    return value;
  }
  function hasUnresolvedTemp(value, idMap) {
    if (typeof value === "string") return /^temp-/.test(value) && !idMap[value];
    if (Array.isArray(value)) return value.some(function (v) { return hasUnresolvedTemp(v, idMap); });
    if (value && typeof value === "object" && !(typeof Blob !== "undefined" && value instanceof Blob)) {
      return Object.keys(value).some(function (k) { return hasUnresolvedTemp(value[k], idMap); });
    }
    return false;
  }
  function tempId(kind) {
    return "temp-" + kind + "-" + Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 9);
  }

  /* ---------- storage ---------- */
  function lsGet(key) {
    try { var v = localStorage.getItem(PREFIX + key); return v ? JSON.parse(v) : null; }
    catch (e) { return null; }
  }
  function lsSet(key, value) {
    try {
      if (value == null) localStorage.removeItem(PREFIX + key);
      else localStorage.setItem(PREFIX + key, JSON.stringify(value));
      return true;
    } catch (e) { return false; } // quota / private mode
  }
  function userKey(key) { return (userId || "anon") + ":" + key; }

  var idbPromise = null;
  function idb() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise(function (resolve) {
      if (typeof indexedDB === "undefined") return resolve(null);
      var req;
      try { req = indexedDB.open("mamar-tong-offline", 1); }
      catch (e) { return resolve(null); }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "id" });
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv", { keyPath: "key" });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
    });
    return idbPromise;
  }
  function idbTx(store, mode, fn) {
    return idb().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(store, mode);
        var req = fn(tx.objectStore(store));
        tx.oncomplete = function () { resolve(req && req.result); };
        tx.onerror = function () { reject(tx.error); };
        tx.onabort = function () { reject(tx.error); };
      });
    });
  }
  /* Fallback queue (no IndexedDB): localStorage, media blobs cannot be
     stored there so media items keep metadata only and fail honestly. */
  function fallbackQueue() { return lsGet("outbox") || []; }
  function fallbackSave(items) { lsSet("outbox", items); }

  function outboxAdd(item) {
    item.userId = item.userId || userId;
    item.createdAt = item.createdAt || Date.now();
    item.attempts = item.attempts || 0;
    return idbTx("outbox", "readwrite", function (s) { return s.put(item); })
      .then(function (r) {
        if (r === null && !(typeof indexedDB !== "undefined")) throw new Error("no-idb");
        return item;
      })
      .catch(function () {
        var items = fallbackQueue();
        var copy = Object.assign({}, item); delete copy.blob;
        items.push(copy); fallbackSave(items);
        return item;
      })
      .then(function (it) { refreshQueueCount(); return it; });
  }
  function outboxList(forUser) {
    return idbTx("outbox", "readonly", function (s) { return s.getAll(); })
      .then(function (rows) {
        var items = rows && rows.length ? rows : fallbackQueue();
        return sortQueue(items.filter(function (i) {
          return !forUser || i.userId === forUser;
        }));
      })
      .catch(function () {
        return sortQueue(fallbackQueue().filter(function (i) {
          return !forUser || i.userId === forUser;
        }));
      });
  }
  function outboxRemove(id) {
    fallbackSave(fallbackQueue().filter(function (i) { return i.id !== id; }));
    return idbTx("outbox", "readwrite", function (s) { return s.delete(id); })
      .catch(function () {})
      .then(refreshQueueCount);
  }
  function outboxUpdate(item) {
    return idbTx("outbox", "readwrite", function (s) { return s.put(item); })
      .catch(function () {
        var items = fallbackQueue().map(function (i) {
          if (i.id !== item.id) return i;
          var copy = Object.assign({}, item); delete copy.blob; return copy;
        });
        fallbackSave(items);
      });
  }

  function cacheSet(key, value) {
    lsSet(userKey(key), value);
    return idbTx("kv", "readwrite", function (s) {
      return s.put({ key: userKey(key), value: value, at: Date.now() });
    }).catch(function () {});
  }
  function cacheGet(key) {
    var local = lsGet(userKey(key));
    if (local != null) return Promise.resolve(local);
    return idbTx("kv", "readonly", function (s) { return s.get(userKey(key)); })
      .then(function (row) { return row ? row.value : null; })
      .catch(function () { return null; });
  }
  function idMapGet() { return lsGet(userKey("idmap")) || {}; }
  function idMapSet(temp, real) {
    var map = idMapGet(); map[temp] = real;
    var keys = Object.keys(map);
    if (keys.length > 200) keys.slice(0, keys.length - 200).forEach(function (k) { delete map[k]; });
    lsSet(userKey("idmap"), map);
    return map;
  }

  /* Clear everything cached for a user (logout / account switch). */
  function clearUserData(forUser) {
    var uid = forUser || userId;
    lsSet("profile", null);
    if (uid) { lsSet(uid + ":profile", null); lsSet(uid + ":idmap", null); }
    try {
      Object.keys(localStorage)
        .filter(function (k) {
          return k.indexOf(PREFIX) === 0 &&
            (!uid || k.indexOf(PREFIX + uid + ":") === 0 || k === PREFIX + "profile");
        })
        .forEach(function (k) { localStorage.removeItem(k); });
      if (uid) {
        fallbackSave(fallbackQueue().filter(function (i) { return i.userId !== uid; }));
      }
    } catch (e) { /* ignore */ }
    return outboxList(uid).then(function (items) {
      return Promise.all(items.map(function (i) { return outboxRemove(i.id); }));
    }).then(function () {
      return idbTx("kv", "readwrite", function (s) { return s.getAll(); })
        .then(function (rows) {
          return Promise.all((rows || [])
            .filter(function (r) { return !uid || r.key.indexOf(uid + ":") === 0; })
            .map(function (r) {
              return idbTx("kv", "readwrite", function (s) { return s.delete(r.key); });
            }));
        }).catch(function () {});
    }).then(refreshQueueCount);
  }

  /* ---------- UI: offline pill + install banner ---------- */
  function el(id, className, html) {
    var node = document.getElementById(id);
    if (!node) {
      node = document.createElement("div");
      node.id = id; node.className = className; node.innerHTML = html;
      document.body.appendChild(node);
    }
    return node;
  }
  function updatePill() {
    if (typeof document === "undefined" || !document.body) return;
    var pill = el("offline-pill", "offline-pill", "");
    var online = navigator.onLine !== false;
    if (online && !queueCount) { pill.hidden = true; return; }
    pill.hidden = false;
    pill.classList.toggle("is-online", online);
    pill.innerHTML = online
      ? "⏳ Sending " + queueCount + " queued…"
      : "📴 অফলাইন — Offline" + (queueCount
          ? " · " + queueCount + " queued, will send when internet returns"
          : " · showing saved chats & feed");
  }
  function refreshQueueCount() {
    if (!userId) { queueCount = 0; updatePill(); return Promise.resolve(0); }
    return outboxList(userId).then(function (items) {
      queueCount = items.length; updatePill(); return queueCount;
    }).catch(function () { return queueCount; });
  }
  function showInstallBanner() {
    if (typeof document === "undefined" || !document.body) return;
    if (global.matchMedia && matchMedia("(display-mode: standalone)").matches) return;
    if (navigator.standalone) return;
    var dismissed = lsGet("install-dismissed");
    if (dismissed && Date.now() - dismissed < 7 * 24 * 3600 * 1000) return;
    var isIos = /iphone|ipad|ipod/i.test(navigator.userAgent || "");
    if (!deferredInstall && !isIos) return;
    var banner = el("install-banner", "install-banner",
      '<img src="assets/logo.svg" alt="" class="install-banner-logo">' +
      '<span class="install-banner-text"><strong>Install Mamar Tong</strong>' +
      "<small>" + (isIos && !deferredInstall
        ? "Tap Share, then Add to Home Screen — chats open offline too."
        : "Home-screen app, opens offline, messages queue and send later.") +
      "</small></span>" +
      (deferredInstall ? '<button type="button" class="btn btn-primary btn-small" id="install-banner-btn">Install</button>' : "") +
      '<button type="button" class="install-banner-close" id="install-banner-close" aria-label="Dismiss">✕</button>');
    banner.hidden = false;
    var btn = document.getElementById("install-banner-btn");
    if (btn) btn.onclick = function () {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      deferredInstall.userChoice.then(function () {
        deferredInstall = null; banner.hidden = true;
      });
    };
    document.getElementById("install-banner-close").onclick = function () {
      lsSet("install-dismissed", Date.now()); banner.hidden = true;
    };
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    if (!/^https?:$/.test(location.protocol)) return Promise.resolve(null);
    var hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", function () {
      if (!hadController) return;
      try {
        if (sessionStorage.getItem("mt-sw-reloaded") === VERSION) return;
        sessionStorage.setItem("mt-sw-reloaded", VERSION);
      } catch (e) { /* ignore */ }
      location.reload();
    });
    return navigator.serviceWorker.register("sw.js?v=" + VERSION, { scope: "./" })
      .catch(function () { return null; });
  }

  function initUi() {
    updatePill();
    global.addEventListener("online", function () {
      updatePill();
      global.dispatchEvent(new CustomEvent("mt-online"));
    });
    global.addEventListener("offline", function () {
      updatePill();
      global.dispatchEvent(new CustomEvent("mt-offline"));
    });
    global.addEventListener("beforeinstallprompt", function (event) {
      event.preventDefault();
      deferredInstall = event;
      showInstallBanner();
    });
    global.addEventListener("appinstalled", function () {
      deferredInstall = null;
      var banner = document.getElementById("install-banner");
      if (banner) banner.hidden = true;
    });
    setTimeout(showInstallBanner, 2500); // iOS hint path
    registerServiceWorker();
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initUi);
    } else initUi();
  }

  var api = {
    VERSION: VERSION,
    isOnline: function () { return typeof navigator === "undefined" || navigator.onLine !== false; },
    isNetworkError: isNetworkError,
    tempId: tempId,
    setUser: function (id) { userId = id || null; return refreshQueueCount(); },
    getUser: function () { return userId; },
    cacheSet: cacheSet, cacheGet: cacheGet,
    saveProfile: function (profile) {
      if (!profile) return;
      userId = profile.id;
      lsSet("profile", profile);
      cacheSet("profile", profile);
    },
    savedProfile: function () { return lsGet("profile"); },
    outboxAdd: outboxAdd, outboxList: outboxList,
    outboxRemove: outboxRemove, outboxUpdate: outboxUpdate,
    idMapGet: idMapGet, idMapSet: idMapSet,
    resolveIds: resolveIds, hasUnresolvedTemp: hasUnresolvedTemp,
    clearUserData: clearUserData,
    refreshQueueCount: refreshQueueCount,
    queueCount: function () { return queueCount; },
    updatePill: updatePill,
    _pure: { isNetworkError: isNetworkError, sortQueue: sortQueue,
             resolveIds: resolveIds, hasUnresolvedTemp: hasUnresolvedTemp },
  };
  global.MTOffline = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
