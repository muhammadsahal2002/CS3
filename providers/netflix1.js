// netflix-tv.js – Netflix (nf) – TV endpoints, OTP login
// Same search/select/token-cache logic as the mobile netflix.js, only the site calls differ:
//   mobile: ad-verification unlock -> t_hash_t cookie -> net52.cc/mobile/*.php
//   tv    : OTP entered in Nuvio settings -> usertoken header -> tv.imgcdn.kim/newtv/*.php
// The Cloudflare Worker still stores one record per IP (cf-connecting-ip), same as the mobile scripts;
// nothing here needs to pass or track an IP, the Worker does that on its own.
"use strict";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE = "https://api.themoviedb.org/3";

// Cloudflare Worker (token source), same Worker as the mobile scripts, different record (usertoken, not t_hash_t)
const CF_URL = "https://nftoken.taharimbadhon27.workers.dev/";
const CF_KEY = "wx9am76cgk";

// ---- domain discovery (from the captured mobiledetects.com/checknewtv.php) ----
const DOMAIN_API = "https://mobiledetects.com/checknewtv.php";
let MAIN_URL = "https://tv.imgcdn.kim";   // fallback, overwritten by fetchLiveDomain()
const REFERER = "https://net52.cc";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0 /OS.GatuNewTV v1.0";

const DEFAULT_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-GB,en-US;q=0.9,en;q=0.8",
  "Cache-Control": "no-cache, no-store, must-revalidate",
  "Pragma": "no-cache",
  "Expires": "0"
};

let usertoken = null;
let tokenFetchedAt = 0;
const TOKEN_TTL_MS = 3 * 60 * 60 * 1000;   // local cache, same as the mobile scripts

function log(m) { console.log("[NetflixTV] " + m); }
function now() { return Date.now(); }

// ---------- Nuvio settings (OTP) ----------
// [ASSUMED] the exact shape Nuvio expects for onSettings()/settings access was not something I could verify;
// this keeps the interface you already had, since nothing told me it was wrong.
function getSetting(key, defaultVal) {
  try {
    const settings = (typeof globalThis !== "undefined" && globalThis.SCRAPER_SETTINGS) || {};
    return settings[key] != null && settings[key] !== "" ? settings[key] : defaultVal;
  } catch (e) { return defaultVal; }
}

async function onSettings() {
  return [
    { type: "header", label: "Netflix TV" },
    {
      type: "text",
      key: "otp",
      label: "OTP code",
      description: "Get a fresh 6-digit code from " + MAIN_URL + "/newtv/ and enter it here. Saved per your IP, reused until it expires.",
      defaultValue: ""
    }
  ];
}

// ---------- Language priority (identical to the mobile script) ----------
function langPriority(title) {
  const t = (title || "").toLowerCase();
  if (/\bhindi\b/.test(t)) return 100;
  if (/\benglish\b/.test(t)) return 90;
  if (!/\b(tamil|telugu|malayalam|kannada|bengali|marathi)\b/.test(t)) return 50;
  return 10;
}

function pickBestResult(results, year) {
  if (!results || !results.length) return null;
  let best = null, bestScore = -1;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    let score = langPriority(r.t) * 10;
    if (year && r.y === year) score += 5;
    if (score > bestScore) { bestScore = score; best = r; }
  }
  return best;
}

function normalizeTitleForSearch(str) {
  return String(str || "").replace(/[^a-zA-Z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

// ---------- Domain discovery ----------
async function fetchLiveDomain() {
  try {
    const r = await fetch(DOMAIN_API, { headers: { "User-Agent": UA, "Accept": "application/json, text/plain, */*", "X-Requested-With": "NetmirrorNewTV v1.0" } });
    if (!r.ok) return MAIN_URL;
    const j = await r.json();
    if (j && j.token_hash) {
      let decoded;
      try { decoded = typeof atob === "function" ? atob(j.token_hash) : Buffer.from(j.token_hash, "base64").toString("utf8"); }
      catch (e) { decoded = null; }
      if (decoded && decoded.indexOf("http") === 0) {
        const d = decoded.replace(/\/+$/, "");
        log("live domain: " + d);
        return d;
      }
    }
  } catch (e) { log("domain discovery failed: " + e.message); }
  return MAIN_URL;
}

// ---------- OTP token (replaces the mobile script's ad-verification unlock) ----------
// Worker record shape: { otp, usertoken, expiry }
async function cfRead() {
  try {
    const r = await fetch(CF_URL, { headers: { "x-key": CF_KEY } });
    if (!r.ok) { log("Worker GET -> HTTP " + r.status); return null; }
    const text = await r.text();
    if (!text) return null;
    const j = JSON.parse(text);
    const rec = j.record || j;
    if (!rec || !rec.usertoken) return null;
    if (rec.expiry && rec.expiry <= now()) { log("Worker token expired"); return null; }
    return rec;
  } catch (e) { log("Worker GET failed: " + e.message); return null; }
}

function cfWrite(rec) {
  return fetch(CF_URL, {
    method: "PUT",
    headers: { "x-key": CF_KEY, "Content-Type": "application/json" },
    body: JSON.stringify(rec)
  }).then(function(r) { log("Worker PUT -> HTTP " + r.status); })
    .catch(function(e) { log("Worker PUT failed: " + e.message); });
}

// usertoken = "hash::hash2::timestamp::flag" — same convention as the mobile t_hash_t
function tokenExpiry(tok) {
  const parts = String(tok || "").split("::");
  if (parts.length >= 3 && /^\d{10}$/.test(parts[2])) {
    return Number(parts[2]) * 1000 + 12 * 3600 * 1000 - 10 * 60 * 1000;   // 12h, 10min safety margin
  }
  return now() + 12 * 3600 * 1000;
}

async function exchangeOtp(otp) {
  const url = MAIN_URL + "/newtv/otp.php";
  const headers = Object.assign({}, DEFAULT_HEADERS, { "otp": String(otp) });
  const r = await fetch(url, { headers: headers });
  if (!r.ok) throw new Error("otp.php HTTP " + r.status);
  const j = await r.json();
  if (!j.usertoken) throw new Error(j.pub_msg ? String(j.pub_msg) : "OTP rejected (empty or wrong code)");
  return j.usertoken;
}

// Worker first; only when it has nothing usable does the OTP actually get spent
async function ensureToken() {
  if (usertoken && (now() - tokenFetchedAt) < TOKEN_TTL_MS) return usertoken;

  const rec = await cfRead();
  if (rec && rec.usertoken) {
    usertoken = rec.usertoken;
    tokenFetchedAt = now();
    log("reusing the token saved in the Worker");
    return usertoken;
  }

  const otp = getSetting("otp", "");
  const cleaned = otp ? String(otp).trim() : "";
  if (!cleaned) throw new Error("No saved token yet, and the OTP setting is empty. Open settings, get a fresh code from " + MAIN_URL + "/newtv/, and enter it.");
  if (!/^\d{4,8}$/.test(cleaned)) throw new Error("OTP must be a 4-8 digit number.");

  log("exchanging OTP " + cleaned + " for a token");
  const tok = await exchangeOtp(cleaned);
  usertoken = tok;
  tokenFetchedAt = now();
  await cfWrite({ otp: cleaned, usertoken: tok, expiry: tokenExpiry(tok) });
  return usertoken;
}

// ---------- HTTP helpers ----------
function baseHeaders(extra) {
  const h = Object.assign({}, DEFAULT_HEADERS, { "ott": "nf", "x-requested-with": "NetmirrorNewTV v1.0" });
  if (usertoken) h["usertoken"] = usertoken;
  return extra ? Object.assign(h, extra) : h;
}

async function fetchJson(url, extraHeaders) {
  const r = await fetch(url, { headers: baseHeaders(extraHeaders) });
  if (!r.ok) throw new Error("HTTP " + r.status + " on " + url);
  return r.json();
}

// ---------- TMDB ----------
// plain request: the site's usertoken/ott headers must not be sent to TMDB
async function tmdbJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("TMDB HTTP " + r.status);
  return r.json();
}

// title + original title + alternative titles, so shows listed under another name can still be matched
function tmdbTitles(d) {
  const list = [d.title || d.name, d.original_title || d.original_name];
  const alt = d.alternative_titles ? (d.alternative_titles.titles || d.alternative_titles.results || []) : [];
  alt.forEach(function(a) {
    if (a && a.title && /^(IN|US|GB)$/.test(a.iso_3166_1 || "") && list.length < 12) list.push(a.title);
  });
  const out = [];
  list.forEach(function(t) { if (t && out.indexOf(t) < 0) out.push(t); });
  return out;
}

async function getTmdbInfo(tmdbId, mediaType) {
  const ep = mediaType === "movie" ? "movie" : "tv";
  const url = TMDB_BASE + "/" + ep + "/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&append_to_response=alternative_titles";
  const d = await tmdbJson(url);
  const title = d.title || d.name;
  const year = d.release_date ? d.release_date.substring(0, 4) : (d.first_air_date ? d.first_air_date.substring(0, 4) : "");
  return { title: title, year: year, originalTitle: d.original_title || d.original_name || "", titles: tmdbTitles(d), seasonTitles: [], seasonYear: "" };
}

// TMDB season name + air year (the site often lists a season under its own name, e.g. "Roadies Rebirth")
async function addSeasonInfo(info, tmdbId, season) {
  info.seasonTitles = [];
  try {
    const d = await tmdbJson(TMDB_BASE + "/tv/" + tmdbId + "/season/" + season + "?api_key=" + TMDB_API_KEY);
    const name = String(d.name || "").trim();
    info.seasonYear = d.air_date ? String(d.air_date).substring(0, 4) : "";
    if (!name || /^season\s*\d+$/i.test(name)) return;
    const bare = name.replace(/^season\s*\d+\s*[:\-]?\s*/i, "").trim() || name;
    [info.title + " " + bare, bare, name].forEach(function(t) {
      if (t && info.seasonTitles.indexOf(t) < 0) info.seasonTitles.push(t);
      if (t && info.titles.indexOf(t) < 0) info.titles.push(t);
    });
    log("TMDB season " + season + ": \"" + name + "\" (" + info.seasonYear + ")");
  } catch (e) {}
}

// ---------- Net52/TV API (same shape as the mobile script's Net52 API, new endpoints) ----------
// search.php needs no usertoken (confirmed by the captured request)
async function search(query) {
  const url = MAIN_URL + "/newtv/search.php?s=" + encodeURIComponent(query);
  const headers = { "ott": "nf", "x-requested-with": "NetmirrorNewTV v1.0" };
  const r = await fetch(url, { headers: Object.assign({}, DEFAULT_HEADERS, headers) });
  if (!r.ok) throw new Error("search HTTP " + r.status);
  const d = await r.json();
  if (d.status !== "y") throw new Error("Search failed: " + (d.error || "unknown"));
  return d.searchResult || [];
}

async function searchWithFallback(originalTitle, year) {
  let results = await search(originalTitle).catch(function() { return []; });

  if (results.length > 0) {
    log("Found " + results.length + " results with title: \"" + originalTitle + "\"");
    if (year) {
      const filtered = results.filter(function(item) { return item.y === year; });
      if (filtered.length > 0) { log("Filtered to " + filtered.length + " results with year " + year); return filtered; }
    }
    return results;
  }

  const normalized = normalizeTitleForSearch(originalTitle);
  log("No results, trying normalized: \"" + normalized + "\"");
  results = await search(normalized).catch(function() { return []; });
  if (results.length === 0) return [];
  if (year) {
    const filtered = results.filter(function(item) { return item.y === year; });
    if (filtered.length > 0) { log("Filtered to " + filtered.length + " results with year " + year); return filtered; }
  }
  return results;
}

async function getPost(id) {
  const url = MAIN_URL + "/newtv/post.php?id=" + id;
  const d = await fetchJson(url, { "lastep": "" });
  if (d.status !== "ok" && d.status !== "y") throw new Error("Post failed: " + (d.error || d.status));
  return d;
}

// post.php's season.s is "Season 1 (13 EP)"; parseInt stops at the first non-digit, so "1" comes out clean
function seasonNumber(s) {
  return parseInt(String(s || "").replace(/^season\s*/i, ""), 10);
}

// ---------- Smart selection: title + type (movie/series) + year + season ----------
const SEL_TAG_RE = /^(hindi|english|tamil|telugu|malayalam|kannada|bengali|marathi|punjabi|gujarati|urdu|dubbed|dual audio|multi audio|\d{4}|season\s*\d+|s\d+|part\s*\d+)\b/i;
const SEL_STOP = { the: 1, a: 1, an: 1, and: 1, mtv: 1, netflix: 1, bbc: 1, hbo: 1, amazon: 1 };

function selClean(t) {
  t = String(t || "");
  let prev;
  do {
    prev = t;
    t = t.replace(/\s*[\(\[]([^\)\]]*)[\)\]]\s*$/, function(m, inner) { return SEL_TAG_RE.test(inner.trim()) ? "" : m; });
  } while (t !== prev);
  return t.replace(/[\s:\-]+season\s*\d+\s*$/i, "");
}
function selTokens(s) {
  s = String(s || "").toLowerCase();
  if (s.normalize) s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  s = s.replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  return s ? s.split(" ").filter(function(w) { return !SEL_STOP[w]; }) : [];
}
function selTitleScore(candTitle, wants) {
  const a = selTokens(selClean(candTitle));
  if (!a.length) return 0;
  let best = 0;
  for (let i = 0; i < wants.length; i++) {
    const b = selTokens(wants[i]);
    if (!b.length) continue;
    if (a.join(" ") === b.join(" ")) return 100;
    const inB = {}, seen = {};
    let inter = 0;
    b.forEach(function(x) { inB[x] = 1; });
    a.forEach(function(x) { if (inB[x] && !seen[x]) { inter++; seen[x] = 1; } });
    const s = Math.round(100 * inter / (a.length + b.length - inter));
    if (s > best) best = s;
  }
  return best;
}
function selYearBonus(itemYear, year, isMovie) {
  const a = parseInt(itemYear, 10), b = parseInt(year, 10);
  if (!a || !b) return 0;
  if (a === b) return 40;
  if (isMovie) return Math.abs(a - b) === 1 ? 15 : -30;
  return -5;
}

async function selectBest(results, info, isMovieType, season) {
  if (!results || !results.length) return null;
  const wants = info.titles || [info.title];
  const pre = results.map(function(it) { return { it: it, s: selTitleScore(it.t, wants) }; });
  pre.sort(function(x, y) { return y.s - x.s; });
  let top = pre.filter(function(x) { return x.s >= 40; }).slice(0, 8);
  if (!top.length) top = pre.slice(0, 4);

  const scored = await Promise.all(top.map(async function(x) {
    let post;
    try { post = await getPost(x.it.id); } catch (e) { return null; }
    const isM = post.type === "m" || (!post.type && !(post.season && post.season.length));
    if (isM !== isMovieType) {
      log("  skip \"" + x.it.t + "\" (wrong type: " + (isM ? "movie" : "series") + ")");
      return null;
    }
    const ts = Math.max(x.s, selTitleScore(post.title || "", wants));
    const iy = post.year || x.it.y;
    const wantYear = (!isMovieType && info.seasonYear) ? info.seasonYear : info.year;
    let score = ts + selYearBonus(iy, wantYear, isMovieType) + Math.round(langPriority(x.it.t) / 10);
    if (!isMovieType) {
      const has = (post.season || []).some(function(s) { return seasonNumber(s.s) === season; });
      if (!has) {
        log("  skip \"" + x.it.t + "\" (no season " + season + "; site has seasons: " + (post.season || []).map(function(s) { return seasonNumber(s.s); }).join(",") + ")");
        return null;
      }
      score += 25;
    }
    const iyn = parseInt(iy, 10);
    const yearHit = !!iyn && (iyn === parseInt(info.year, 10) || iyn === parseInt(info.seasonYear, 10));
    const accepted = ts >= 70 || (ts >= 45 && yearHit);
    log("  candidate \"" + x.it.t + "\" title=" + ts + " year=" + iy + " score=" + score + (accepted ? "" : " (rejected)"));
    return accepted ? { item: x.it, post: post, score: score } : null;
  }));
  const ok = scored.filter(Boolean).sort(function(a, b) { return b.score - a.score; });
  return ok.length ? ok[0] : null;
}

async function pickMatch(results, info, isMovieType, season) {
  let pick = await selectBest(results, info, isMovieType, season);
  if (pick) return pick;
  const tried = {};
  tried[selTokens(info.title).join(" ")] = 1;
  const extra = (info.seasonTitles || []).concat([info.originalTitle]).concat((info.titles || []).slice(2, 4));
  for (let i = 0; i < extra.length; i++) {
    const q = extra[i];
    const key = selTokens(q).join(" ");
    if (!q || !key || tried[key]) continue;
    tried[key] = 1;
    log("No match yet, searching: \"" + q + "\"");
    let r2 = [];
    try { r2 = await search(q); } catch (e) {}
    pick = await selectBest(r2, info, isMovieType, season);
    if (pick) return pick;
  }
  throw new Error("No matching " + (isMovieType ? "movie" : "series") + " for \"" + info.title + "\" (" + info.year + ")");
}

async function getEpisodes(seasonId, seriesId) {
  let out = [];
  let page = 1;
  let hasNext = true;
  while (hasNext) {
    let url = MAIN_URL + "/newtv/episodes.php?id=" + seasonId;
    if (page > 1) url += "&page=" + page;
    const d = await fetchJson(url, {});
    if (!d.episodes) break;
    out = out.concat(d.episodes);
    if (d.nextPageShow === 1 && d.nextPage) page = d.nextPage;
    else hasNext = false;
  }
  return out;
}

async function getPlayer(id) {
  const url = MAIN_URL + "/newtv/player.php?id=" + id;
  const d = await fetchJson(url, {});
  if (!d.video_link) throw new Error("No video_link in player response");
  return d;
}

// ---------- master playlist (TV has no playlist.php with ready-made sources, so the master is parsed
// just enough to pull out the subtitle tracks; the video itself always plays through the master so
// ExoPlayer keeps the separate audio-language tracks it carries) ----------
function parseAttrs(s) {
  const out = {};
  const re = /([A-Z0-9\-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function parseSubtitles(text, masterUrl) {
  const subs = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.indexOf("#EXT-X-MEDIA:") !== 0) continue;
    const attrs = parseAttrs(line.slice("#EXT-X-MEDIA:".length));
    if (attrs.TYPE !== "SUBTITLES" || !attrs.URI) continue;
    let uri;
    try { uri = new URL(attrs.URI, masterUrl).href; } catch (e) { uri = attrs.URI; }
    subs.push({
      url: uri,
      language: attrs.NAME || attrs.LANGUAGE || "Subtitle",
      default: attrs.DEFAULT === "YES"
    });
  }
  return subs;
}

// ---------- Main entry point ----------
async function getStreams(tmdbId, mediaType, season, episode) {
  await ensureToken();
  MAIN_URL = await fetchLiveDomain();

  const info = await getTmdbInfo(tmdbId, mediaType);
  const isMovieType = mediaType === "movie";
  if (!isMovieType) await addSeasonInfo(info, tmdbId, season);
  log("TMDB: \"" + info.title + "\" (" + info.year + ") [" + (isMovieType ? "Movie" : "Series") + "]");

  const results = await searchWithFallback(info.title, info.year).catch(function() { return []; });
  log("Search results: " + results.length);
  results.slice(0, 10).forEach(function(item) { log("  \"" + item.t + "\" (year: " + (item.y || "unknown") + ") id=" + item.id); });

  // title + type + year + season matching (replaces the old language-only pick)
  const pick = await pickMatch(results, info, isMovieType, season);
  const selected = pick.item;
  const post = pick.post;
  log("Selected: \"" + selected.t + "\" (" + (post.year || selected.y || "") + ") type=" + post.type);

  let contentId;
  const isMovie = isMovieType;

  if (isMovie) {
    contentId = post.main_id || selected.id;
    log("Movie, using ID: " + contentId);
  } else {
    const seasonList = post.season || [];
    let targetSeasonId = null;
    for (const s of seasonList) { if (seasonNumber(s.s) === season) { targetSeasonId = s.id; break; } }
    if (!targetSeasonId) throw new Error("Season " + season + " not found");
    log("Season ID: " + targetSeasonId);

    const episodes = await getEpisodes(targetSeasonId, selected.id);
    if (!episodes.length) throw new Error("No episodes for season " + season);

    let targetEp = null;
    for (const ep of episodes) {
      const epNum = parseInt(String(ep.ep).replace(/^E/i, ""), 10);
      if (epNum === episode) { targetEp = ep; break; }
    }
    if (!targetEp) throw new Error("Episode " + episode + " not found");
    log("Found episode: " + targetEp.t + " (ID: " + targetEp.id + ")");
    contentId = targetEp.id;
  }

  const player = await getPlayer(contentId);
  const referer = player.referer || REFERER;

  const headers = {
    Referer: referer,
    "User-Agent": UA,
    "X-Requested-With": "NetmirrorNewTV v1.0"
  };

  let subtitles = [];
  try {
    const masterRes = await fetch(player.video_link, { headers: headers });
    const rawM3U8 = await masterRes.text();
    subtitles = parseSubtitles(rawM3U8, player.video_link);
    log("subtitles: " + subtitles.length);
  } catch (e) { log("could not read the master playlist for subtitles: " + e.message); }

  // Same shape as the mobile script's playlist.sources.map(...): one entry per playable source.
  // The TV player only ever gives one (the master playlist carries every quality + every audio track).
  const cacheBuster = "?t=" + Date.now();
  return [{
    name: "Netflix",
    title: (player.title || info.title) + (player.ep ? " " + player.ep : "") + (player.ep_title ? " - " + player.ep_title : "") + " | Auto",
    url: player.video_link + cacheBuster,
    quality: "Auto",
    headers: headers,
    subtitles: subtitles
  }];
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    getStreams: getStreams,
    onSettings: onSettings,
    // used only by test-netflix-tv.js
    _internals: {
      ensureToken: ensureToken, cfRead: cfRead, cfWrite: cfWrite, exchangeOtp: exchangeOtp,
      fetchLiveDomain: fetchLiveDomain, getTmdbInfo: getTmdbInfo, search: search, searchWithFallback: searchWithFallback,
      getPost: getPost, getEpisodes: getEpisodes, getPlayer: getPlayer, parseSubtitles: parseSubtitles,
      pickBestResult: pickBestResult, seasonNumber: seasonNumber,
      getToken: function() { return usertoken; }, resetToken: function() { usertoken = null; tokenFetchedAt = 0; },
      setMain: function(v) { MAIN_URL = v; }, getMain: function() { return MAIN_URL; }
    }
  };
} else {
  global.getStreams = getStreams;
  global.onSettings = onSettings;
}
