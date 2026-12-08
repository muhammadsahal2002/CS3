// primevideo_tv.js – Prime Video (pv) – TV version
// Identical to netflix_tv.js (same search, matching, season/episode lookup, playlist handling); the only
// differences are the ott header ("pv") and the token: this script never asks for an OTP, it only reads
// the usertoken that netflix_tv.js generated and saved in the Cloudflare Worker.
"use strict";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE = "https://api.themoviedb.org/3";

// [FIXED] Same Worker and same key as netflix_tv.js — the Worker only ever looks at the caller's IP
// (cf-connecting-ip), never at a query string, so "?k=tv" was not a separate slot: it was silently
// ignored and this was reading/writing the exact same record as the mobile ad-unlock scripts. Dropping
// the query string here doesn't create a new problem, it just stops hiding the one that already existed:
// if a mobile script's record (no usertoken field) is ever the most recent write to this IP, this will
// correctly report "no valid usertoken" rather than silently using the wrong shape.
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
let AUTH_ERROR = null;   // set when the site refuses the usertoken, so the real reason is reported
let tokenFetchedAt = 0;
const TOKEN_TTL_MS = 30 * 60 * 1000;   // same local cache window as netflix_tv.js

function log(m) { console.log("[PrimeTV] " + m); }
function now() { return Date.now(); }

// =========================================================================
// Token: read-only, the usertoken that Netflix TV saved in the Worker
// (same cfLoad() as netflix_tv.js; this script just never calls exchangeOtp/cfSave)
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
    if (rec.expiry && rec.expiry <= now()) { log("saved token expired"); return null; }
    if (String(rec.usertoken).split("::").length < 3) return null;
    return rec;
  } catch (e) { log("Worker GET failed: " + e.message); return null; }
}

// [UPDATED] one retry on a transient Worker/network miss, same spirit as netflix_tv.js falling back to
// its cached token on an OTP-exchange failure: here there is no OTP to fall back to, so a brief retry
// is the only thing this read-only script can still do before giving up.
async function ensureToken() {
  if (usertoken && (now() - tokenFetchedAt) < TOKEN_TTL_MS) return usertoken;

  let rec = await cfLoad();
  if (!rec) {
    await new Promise(function(resolve) { setTimeout(resolve, 1000); });
    rec = await cfLoad();
  }
  if (!rec) {
    throw new Error("No valid usertoken saved for this IP. Run the Netflix TV script once (enter the OTP in its settings), then try again.");
  }
  usertoken = rec.usertoken;
  tokenFetchedAt = now();
  log("using the Netflix TV token saved in the Worker");
  return usertoken;
}

// =========================================================================
// HTTP helpers
// =========================================================================
function baseHeaders(extra) {
  const h = Object.assign({}, DEFAULT_HEADERS, { "ott": "pv", "x-requested-with": "NetmirrorNewTV v1.0" });
  if (usertoken) h["usertoken"] = usertoken;
  return extra ? Object.assign(h, extra) : h;
}

async function fetchJson(url, extraHeaders) {
  const r = await fetch(url, { headers: baseHeaders(extraHeaders) });
  if (!r.ok) {
    const hint = (r.status === 401 || r.status === 403) ? " (the saved usertoken was refused - refresh it with the Netflix TV script)" : "";
    throw new Error("HTTP " + r.status + " on " + url + hint);
  }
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

// The TV search looks for the typed text inside a title, and results carry no year.
// "MTV Roadies" finds nothing while "Roadies" finds "Roadies Rebirth", so several forms are tried.
function searchQueries(info) {
  const out = [], seen = {};
  const add = function(q) {
    q = String(q || "").trim();
    const k = q.toLowerCase();
    if (q && !seen[k]) { seen[k] = 1; out.push(q); }
  };
  add(info.title);
  add(normalizeTitleForSearch(info.title));
  const toks = selTokens(info.title);           // network words such as "mtv" are dropped
  add(toks.join(" "));
  (info.seasonTitles || []).forEach(add);
  add(info.originalTitle);
  (info.titles || []).slice(2, 4).forEach(add);
  toks.slice().sort(function(a, b) { return b.length - a.length; }).slice(0, 2).forEach(function(w) { if (w.length >= 4) add(w); });
  return out;
}

const POST_CACHE = {};
function getPost(id) {
  if (!POST_CACHE[id]) {
    POST_CACHE[id] = (async function() {
      const d = await fetchJson(baseUrl() + "/post.php?id=" + id, { "lastep": "" });
      if (d.status !== "ok" && d.status !== "y") throw new Error("Post failed: " + (d.error || d.status));
      return d;
    })();
    POST_CACHE[id].catch(function() { delete POST_CACHE[id]; });
  }
  return POST_CACHE[id];
}

// post.php's season.s is "Season 21 (16 EP)"; the number is what follows "Season"
function seasonNumber(s) {
  return parseInt(String(s || "").replace(/^season\s*/i, ""), 10);
}

// episodes.php?id=<season id>[&page=N]  ->  { episodes, nextPageShow, nextPage }
async function getEpisodePage(seasonId, page) {
  let url = baseUrl() + "/episodes.php?id=" + seasonId;
  if (page > 1) url += "&page=" + page;
  return fetchJson(url);
}

// episode number as the TV site writes it: ep "3", or info ["E3","S21","97m"]
function episodeNumber(ep) {
  const n = parseInt(String(ep.ep).replace(/^E/i, ""), 10);
  if (!isNaN(n)) return n;
  const e = (ep.info || []).filter(function(x) { return /^E\d+$/i.test(x); })[0];
  return e ? parseInt(e.slice(1), 10) : NaN;
}
function episodeSeason(ep) {
  const s = (ep.info || []).filter(function(x) { return /^S\d+$/i.test(x); })[0];
  return s ? parseInt(s.slice(1), 10) : null;
}

// post.php already carries the first page of the SELECTED season (post.episodes, post.nextPage), so that
// season costs no extra request; any other season (or later pages) comes from episodes.php
async function findEpisode(post, season, episode) {
  const seasonList = post.season || [];
  const sObj = seasonList.filter(function(s) { return seasonNumber(s.s) === season; })[0];
  if (!sObj) throw new Error("Season " + season + " not found");
  log("Season ID: " + sObj.id + (sObj.selected ? " (selected, episodes included in post.php)" : ""));

  const match = function(list) { return list.filter(function(ep) { return episodeNumber(ep) === episode; })[0] || null; };
  const rightSeason = function(ep) { const sn = episodeSeason(ep); return sn === null || sn === season; };

  let page = 1, seen = 0;
  if (sObj.selected && Array.isArray(post.episodes) && post.episodes.length) {
    const first = post.episodes.filter(rightSeason);
    seen = first.length;
    const hit = match(first);
    if (hit) return hit;
    if (post.nextPageShow === 1 && post.nextPage) page = post.nextPage; else page = 0;
  }
  while (page > 0) {
    const d = await getEpisodePage(sObj.id, page);
    const list = (d.episodes || []).filter(rightSeason);
    seen += list.length;
    const hit = match(list);
    if (hit) return hit;
    page = (d.nextPageShow === 1 && d.nextPage) ? d.nextPage : 0;
  }
  if (!seen) throw new Error("No episodes for season " + season);
  throw new Error("Episode " + episode + " not found (season " + season + " has " + seen + " episodes)");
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
    try { post = await getPost(x.it.id); } catch (e) { if (/HTTP 40[13]/.test(e.message)) AUTH_ERROR = e.message; return null; }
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

async function findMatch(info, isMovieType, season) {
  const queries = searchQueries(info);
  const pool = {};
  let anyError = false;

  const run = async function() {
    for (let i = 0; i < queries.length; i++) {
      let r = [];
      try { r = await search(queries[i]); } catch (e) { anyError = true; log("search \"" + queries[i] + "\" failed: " + e.message); continue; }
      log("search \"" + queries[i] + "\" -> " + r.length + " result(s)");
      r.slice(0, 6).forEach(function(item) { log("  \"" + item.t + "\" id=" + item.id); });
      const fresh = r.filter(function(item) { return !pool[item.id]; });
      fresh.forEach(function(item) { pool[item.id] = 1; });
      if (!fresh.length) continue;
      const pick = await selectBest(fresh, info, isMovieType, season);
      if (pick) return pick;
    }
    return null;
  };

  let pick = await run();
  if (!pick && anyError && await rediscoverDomain()) { Object.keys(pool).forEach(function(k) { delete pool[k]; }); pick = await run(); }
  if (!pick && AUTH_ERROR) throw new Error(AUTH_ERROR);
  if (!pick) throw new Error("No matching " + (isMovieType ? "movie" : "series") + " for \"" + info.title + "\" (" + info.year + ")");
  return pick;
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

  const pick = await findMatch(info, isMovieType, season);
  const item = pick.item, post = pick.post;
  log("Selected: \"" + item.t + "\" (" + (post.year || item.y || "") + ") type=" + post.type);

  let contentId;
  if (isMovieType) {
    contentId = post.main_id || item.id;
    log("Movie, using ID: " + contentId);
  } else {
    const targetEp = await findEpisode(post, season, episode);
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
    name: "Prime Video",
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
        name: "Prime Video [" + v.h + "p]",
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
  module.exports = { getStreams: getStreams };
} else {
  global.getStreams = getStreams;
}
