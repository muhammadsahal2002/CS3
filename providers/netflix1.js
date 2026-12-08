// netflix_tv.js – Netflix (nf) – TV version
// Same logic as the mobile netflix.js (TMDB info, title/type/year/season matching, search fallbacks, episode lookup).
// Only the site side differs:
//   mobile: ad-verification unlock -> t_hash_t cookie -> net52.cc/mobile/*.php
//   tv    : OTP typed in Nuvio settings -> usertoken header -> tv.imgcdn.kim/newtv/*.php
// The Cloudflare Worker keeps one record per IP: { otp, usertoken, expiry }.
"use strict";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE = "https://api.themoviedb.org/3";

const CF_URL = "https://nftoken.taharimbadhon27.workers.dev/";
const CF_KEY = "wx9am76cgk";

let SITE_ORIGIN = "https://tv.imgcdn.kim";
const DOMAIN_API = "https://mobiledetects.com/checknewtv.php";   // only used if the fixed domain stops answering
const REFERER = "https://net52.cc";
function baseUrl() { return SITE_ORIGIN + "/newtv"; }

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0 /OS.GatuNewTV v1.0";

const DEFAULT_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-GB,en-US;q=0.9,en;q=0.8",
  "Cache-Control": "no-cache, no-store, must-revalidate",
  "Pragma": "no-cache",
  "Expires": "0",
  "Connection": "keep-alive"
};

let usertoken = null;
let tokenFetchedAt = 0;
const TOKEN_TTL_MS = 30 * 60 * 1000;

function log(m) { console.log("[NetflixTV] " + m); }
function now() { return Date.now(); }

// ---------- Nuvio settings (OTP) ----------
function getSetting(key, defaultVal) {
  try {
    const settings = (typeof globalThis !== "undefined" && globalThis.SCRAPER_SETTINGS) || {};
    return settings[key] != null && settings[key] !== "" ? settings[key] : defaultVal;
  } catch (e) { return defaultVal; }
}

async function onSettings() {
  return [
    { type: "header", label: "Netflix TV Configuration" },
    {
      type: "text",
      key: "otp",
      label: "OTP Code",
      description: "Enter the 6-digit OTP from " + SITE_ORIGIN + "/newtv/. Saved per IP and reused until it expires; enter a new code any time to replace it.",
      defaultValue: ""
    }
  ];
}

// =========================================================================
// Token: Cloudflare Worker + OTP
// =========================================================================
async function cfLoad() {
  try {
    const r = await fetch(CF_URL, { headers: { "x-key": CF_KEY } });
    if (!r.ok) { log("Worker GET -> HTTP " + r.status); return null; }
    const text = await r.text();
    if (!text) return null;
    const j = JSON.parse(text);
    const rec = j.record || j;
    if (!rec || !rec.usertoken) return null;
    if (rec.expiry && rec.expiry <= now()) { log("Worker token expired"); return null; }
    if (String(rec.usertoken).split("::").length < 3) return null;
    return rec;
  } catch (e) { log("Worker GET failed: " + e.message); return null; }
}

async function cfSave(rec) {
  try {
    const r = await fetch(CF_URL, {
      method: "PUT",
      headers: { "x-key": CF_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(rec)
    });
    log("Token saved to the Worker (HTTP " + r.status + ")");
  } catch (e) { log("Worker PUT failed: " + e.message); }
}

async function exchangeOtp(otp) {
  const url = SITE_ORIGIN + "/newtv/otp.php";
  const r = await fetch(url, { headers: Object.assign({}, DEFAULT_HEADERS, { "otp": String(otp) }) });
  if (!r.ok) throw new Error("otp.php HTTP " + r.status);
  const j = await r.json();
  if (!j.usertoken) throw new Error("OTP exchange failed: " + (j.pub_msg || "invalid or expired OTP"));
  return j;
}

// usertoken = "hash::hash2::timestamp::flag"
function expiryFromToken(tok) {
  const parts = String(tok).split("::");
  if (parts.length >= 3 && /^\d{10}$/.test(parts[2])) {
    return Number(parts[2]) * 1000 + 12 * 3600 * 1000 - 5 * 60 * 1000;
  }
  return now() + 6 * 3600 * 1000;
}

// 1) the saved token is reused as long as it is valid and no different OTP was typed in settings
// 2) a new/different OTP is exchanged and saved
// 3) if the exchange fails but a saved token exists, that token is still used
async function ensureToken() {
  if (usertoken && (now() - tokenFetchedAt) < TOKEN_TTL_MS) return usertoken;

  const cf = await cfLoad();
  const settingOtp = getSetting("otp", "");
  const otp = settingOtp ? String(settingOtp).trim() : "";

  if (cf && (!otp || !cf.otp || otp === String(cf.otp))) {
    usertoken = cf.usertoken;
    tokenFetchedAt = now();
    log("using the token saved in the Worker");
    return usertoken;
  }

  if (!otp) throw new Error("No saved token and the OTP setting is empty. Open settings and enter the 6-digit code from " + SITE_ORIGIN + "/newtv/");
  if (!/^\d{4,8}$/.test(otp)) throw new Error("OTP must be a 4-8 digit number.");

  log("exchanging OTP " + otp.slice(0, 2) + "****");
  try {
    const j = await exchangeOtp(otp);
    usertoken = j.usertoken;
    tokenFetchedAt = now();
    await cfSave({ otp: otp, usertoken: usertoken, expiry: expiryFromToken(usertoken) });
    return usertoken;
  } catch (e) {
    if (cf) {
      log("OTP exchange failed (" + e.message + ") - falling back to the saved token");
      usertoken = cf.usertoken;
      tokenFetchedAt = now();
      return usertoken;
    }
    throw e;
  }
}

// =========================================================================
// HTTP helpers
// =========================================================================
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

// TMDB gets a plain request: the site's usertoken must never be sent to it
async function tmdbJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("TMDB HTTP " + r.status);
  return r.json();
}

// if the fixed domain stops answering, ask the discovery endpoint once for the current one
async function rediscoverDomain() {
  try {
    const r = await fetch(DOMAIN_API, { headers: { "User-Agent": UA, "Accept": "application/json, text/plain, */*", "X-Requested-With": "NetmirrorNewTV v1.0" } });
    if (!r.ok) return false;
    const j = await r.json();
    if (!j || !j.token_hash) return false;
    let decoded = null;
    try { decoded = typeof atob === "function" ? atob(j.token_hash) : Buffer.from(j.token_hash, "base64").toString("utf8"); } catch (e) {}
    if (decoded && decoded.indexOf("http") === 0) {
      const d = decoded.replace(/\/+$/, "");
      if (d !== SITE_ORIGIN) { log("live domain: " + d); SITE_ORIGIN = d; return true; }
    }
  } catch (e) { log("domain discovery failed: " + e.message); }
  return false;
}

// =========================================================================
// TMDB (same info the mobile version collects)
// =========================================================================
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
  const d = await tmdbJson(TMDB_BASE + "/" + ep + "/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&append_to_response=alternative_titles");
  const title = d.title || d.name;
  const year = d.release_date ? d.release_date.substring(0, 4) : (d.first_air_date ? d.first_air_date.substring(0, 4) : "");
  return { title: title, year: year, originalTitle: d.original_title || d.original_name || "", titles: tmdbTitles(d), seasonTitles: [], seasonYear: "" };
}

// the site often lists a season under its own name (e.g. "Roadies Rebirth")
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

// =========================================================================
// TV API (same calls as the mobile Net52 API, new endpoints)
// =========================================================================
function normalizeTitleForSearch(str) {
  return String(str || "").replace(/[^a-zA-Z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

async function search(query) {
  const d = await fetchJson(baseUrl() + "/search.php?s=" + encodeURIComponent(query));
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
  const d = await fetchJson(baseUrl() + "/post.php?id=" + id, { "lastep": "" });
  if (d.status !== "ok" && d.status !== "y") throw new Error("Post failed: " + (d.error || d.status));
  return d;
}

// post.php's season.s is "Season 21 (16 EP)"; the number is what follows "Season"
function seasonNumber(s) {
  return parseInt(String(s || "").replace(/^season\s*/i, ""), 10);
}

async function getEpisodes(seasonId) {
  let out = [];
  let page = 1;
  let hasNext = true;
  while (hasNext) {
    let url = baseUrl() + "/episodes.php?id=" + seasonId;
    if (page > 1) url += "&page=" + page;
    const d = await fetchJson(url);
    if (!d.episodes) break;
    out = out.concat(d.episodes);
    if (d.nextPageShow === 1 && d.nextPage) page = d.nextPage;
    else hasNext = false;
  }
  return out;
}

async function getPlayer(id) {
  const d = await fetchJson(baseUrl() + "/player.php?id=" + id);
  if (!d.video_link) throw new Error("No video_link in player response");
  return d;
}

// =========================================================================
// Selection (identical to the mobile version): title + type + year + season
// =========================================================================
function langPriority(title) {
  const t = (title || "").toLowerCase();
  if (/\bhindi\b/.test(t)) return 100;
  if (/\benglish\b/.test(t)) return 90;
  if (!/\b(tamil|telugu|malayalam|kannada|bengali|marathi)\b/.test(t)) return 50;
  return 10;
}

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

// =========================================================================
// Master playlist: subtitles, audio languages, and (only when safe) separate qualities
// =========================================================================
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
function resolveUrl(u, base) { try { return new URL(u, base).href; } catch (e) { return u; } }

function parseMaster(text, masterUrl) {
  const variants = [], audio = [], subs = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.indexOf("#EXT-X-MEDIA:") === 0) {
      const a = parseAttrs(line.slice("#EXT-X-MEDIA:".length));
      if (a.TYPE === "SUBTITLES" && a.URI) {
        subs.push({ url: resolveUrl(a.URI, masterUrl), language: a.NAME || a.LANGUAGE || "Subtitle", default: a.DEFAULT === "YES" });
      } else if (a.TYPE === "AUDIO") {
        audio.push(a.NAME || a.LANGUAGE || "audio");
      }
    } else if (line.indexOf("#EXT-X-STREAM-INF:") === 0) {
      const a = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
      const next = (lines[i + 1] || "").trim();
      if (!next || next.charAt(0) === "#") continue;
      let h = 0;
      if (a.RESOLUTION && a.RESOLUTION.indexOf("x") > 0) h = parseInt(a.RESOLUTION.split("x")[1], 10);
      variants.push({ bw: parseInt(a.BANDWIDTH || "0", 10), h: h, url: resolveUrl(next, masterUrl), hasAudioGroup: !!a.AUDIO });
    }
  }
  return { variants: variants, audio: audio, subs: subs };
}

// =========================================================================
// Main getStreams
// =========================================================================
async function getStreams(tmdbId, mediaType, season, episode) {
  await ensureToken();

  const info = await getTmdbInfo(tmdbId, mediaType);
  const isMovieType = mediaType === "movie";
  if (!isMovieType) await addSeasonInfo(info, tmdbId, season);
  log("TMDB: \"" + info.title + "\" (" + info.year + ") [" + (isMovieType ? "Movie" : "Series") + "]");

  let results = await searchWithFallback(info.title, info.year);
  if (!results.length && await rediscoverDomain()) {
    results = await searchWithFallback(info.title, info.year);
  }
  log("Search results: " + results.length);
  results.slice(0, 10).forEach(function(item) { log("  \"" + item.t + "\" (year: " + (item.y || "unknown") + ") id=" + item.id); });

  const pick = await pickMatch(results, info, isMovieType, season);
  const item = pick.item, post = pick.post;
  log("Selected: \"" + item.t + "\" (" + (post.year || item.y || "") + ") type=" + post.type);

  let contentId;
  if (isMovieType) {
    contentId = post.main_id || item.id;
    log("Movie, using ID: " + contentId);
  } else {
    const seasonList = post.season || [];
    let targetSeasonId = null;
    for (const s of seasonList) { if (seasonNumber(s.s) === season) { targetSeasonId = s.id; break; } }
    if (!targetSeasonId) throw new Error("Season " + season + " not found");
    log("Season ID: " + targetSeasonId);

    const episodes = await getEpisodes(targetSeasonId);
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
  const streamHeaders = {
    Referer: player.referer || REFERER,
    "User-Agent": UA,
    "X-Requested-With": "NetmirrorNewTV v1.0"
  };

  let master = { variants: [], audio: [], subs: [] };
  try {
    const mr = await fetch(player.video_link, { headers: streamHeaders });
    master = parseMaster(await mr.text(), player.video_link);
    log("master: " + master.variants.length + " variants, " + master.audio.length + " audio, " + master.subs.length + " subtitles");
  } catch (e) { log("could not read the master playlist: " + e.message); }

  // cache buster so the player does not reuse the previous episode (works with or without an existing query)
  const sep = player.video_link.indexOf("?") >= 0 ? "&" : "?";
  const masterUrl = player.video_link + sep + "t=" + Date.now();

  const label = (player.title || info.title) + (player.ep ? " " + player.ep : "") + (player.ep_title ? " - " + player.ep_title : "");
  const audioNote = master.audio.length ? " | Audio: " + master.audio.join(", ") : "";

  // the master always plays: it carries every quality AND the separate audio-language tracks
  const streams = [{
    name: "Netflix",
    title: label + " | Auto" + audioNote,
    url: masterUrl,
    quality: "Auto",
    headers: streamHeaders,
    subtitles: master.subs
  }];

  // a single quality is only offered when its playlist has its own audio (otherwise it would play silent)
  master.variants
    .filter(function(v) { return !v.hasAudioGroup && v.h; })
    .sort(function(a, b) { return b.h - a.h; })
    .forEach(function(v) {
      streams.push({
        name: "Netflix [" + v.h + "p]",
        title: label + " | " + v.h + "p",
        url: v.url,
        quality: v.h + "p",
        headers: streamHeaders,
        subtitles: master.subs
      });
    });

  return streams;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams: getStreams, onSettings: onSettings };
} else {
  global.getStreams = getStreams;
  global.onSettings = onSettings;
}
