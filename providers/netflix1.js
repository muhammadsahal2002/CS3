// netflix_tv.js – Netflix (nf) – TV version with OTP auth
"use strict";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE = "https://api.themoviedb.org/3";

// Cloudflare Worker (token source) - stores per-IP OTP + usertoken
// Expects { otp: "111111", usertoken: "xxxx::yyyy::ts::db", expiry: <ms> }
const CF_URL = "https://nftoken.taharimbadhon27.workers.dev/";
const CF_KEY = "wx9am76cgk";

const BASE_URL = "https://tv.imgcdn.kim/newtv";
const SITE_ORIGIN = "https://tv.imgcdn.kim";
const REFERER = "https://net52.cc";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0 /OS.GatuNewTV v1.0";

const DEFAULT_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "en-GB,en-US;q=0.9,en;q=0.8",
  "Cache-Control": "no-cache, no-store, must-revalidate",
  "Pragma": "no-cache",
  "Expires": "0",
  "Connection": "keep-alive"
};

// ---------- state ----------
let tokenCache = null;      // { usertoken, otp, expiry }
let usertoken = null;       // "aaa::bbb::ts::db"
let otpValue = null;        // "111111"
let tokenFetchedAt = 0;
const TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes (otp tokens are short-lived)

function log(m) { console.log("[NetflixTV] " + m); }
function now() { return Date.now(); }
function ts() { return Math.floor(Date.now() / 1000); }

// ---------- Title/language helpers ----------
function langPriority(title) {
  const t = (title || "").toLowerCase();
  if (/\bhindi\b/.test(t)) return 100;
  if (/\benglish\b/.test(t)) return 90;
  if (!/\b(tamil|telugu|malayalam|kannada|bengali|marathi)\b/.test(t)) return 50;
  return 10;
}
function normalizeTitleForSearch(s) {
  return String(s || "").replace(/[^a-zA-Z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

// ---------- Cloudflare: get stored OTP + usertoken (per-IP) ----------
async function cfLoad() {
  try {
    const r = await fetch(CF_URL, { headers: { "x-key": CF_KEY } });
    if (!r.ok) { log("CF load HTTP " + r.status); return null; }
    const j = JSON.parse(await r.text());
    const rec = j.record || j;
    if (!rec || !rec.usertoken) return null;
    if (rec.expiry && rec.expiry <= now()) { log("CF token expired"); return null; }
    // sanity check usertoken shape: aaa::bbb::ts::db
    const parts = String(rec.usertoken).split("::");
    if (parts.length < 3) { log("CF token malformed"); return null; }
    log("Token loaded from Cloudflare (otp=" + rec.otp + ")");
    return rec;
  } catch (e) {
    log("CF load failed: " + e.message);
    return null;
  }
}

async function cfSave(rec) {
  try {
    await fetch(CF_URL, {
      method: "PUT",
      headers: { "x-key": CF_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(rec)
    });
    log("Token saved to Cloudflare");
  } catch (e) {
    log("CF save failed: " + e.message);
  }
}

// Exchange OTP -> usertoken against the site
async function exchangeOtp(otp) {
  const url = SITE_ORIGIN + "/newtv/otp.php";
  const headers = { ...DEFAULT_HEADERS, "otp": String(otp) };
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error("otp.php HTTP " + r.status);
  const j = await r.json();
  if (!j.usertoken) {
    const msg = j.pub_msg || "invalid OTP";
    throw new Error("OTP exchange failed: " + msg);
  }
  return j;
}

// Compute expiry from usertoken payload (the ::ts:: field is unix seconds, 12h window)
function expiryFromToken(tok) {
  const parts = String(tok).split("::");
  if (parts.length >= 3 && /^\d{10}$/.test(parts[2])) {
    // token timestamp + 12h - 5min safety
    return Number(parts[2]) * 1000 + 12 * 3600 * 1000 - 5 * 60 * 1000;
  }
  return now() + 6 * 3600 * 1000;
}

// Main token resolver: cached -> CF -> require configured OTP -> exchange
async function ensureToken() {
  if (usertoken && (now() - tokenFetchedAt) < TOKEN_TTL_MS) return usertoken;

  // 1) try CF (per-IP persistent)
  const cf = await cfLoad();
  if (cf && cf.usertoken) {
    usertoken = cf.usertoken;
    otpValue = cf.otp || null;
    tokenFetchedAt = now();
    tokenCache = cf;
    return usertoken;
  }

  // 2) need an OTP. Prefer one configured in Nuvio settings.
  const configured = (typeof globalThis !== "undefined" && globalThis.NETFLIX_NF_OTP)
    || (typeof process !== "undefined" && process.env && process.env.NETFLIX_NF_OTP)
    || null;

  if (!configured) {
    throw new Error(
      "Netflix TV requires an OTP. Set NETFLIX_NF_OTP in settings (6-digit code from the site)."
    );
  }
  const cleaned = String(configured).trim();
  if (!/^\d{4,8}$/.test(cleaned)) {
    throw new Error("Configured OTP is not numeric: '" + cleaned + "'");
  }

  log("Exchanging OTP " + cleaned + " for usertoken...");
  const j = await exchangeOtp(cleaned);
  usertoken = j.usertoken;
  otpValue = cleaned;
  tokenFetchedAt = now();
  tokenCache = {
    otp: cleaned,
    usertoken,
    expiry: expiryFromToken(usertoken)
  };
  await cfSave(tokenCache);
  return usertoken;
}

// ---------- request helpers ----------
function baseHeaders(extra = {}) {
  const h = { ...DEFAULT_HEADERS, "ott": "nf", "x-requested-with": "NetmirrorNewTV v1.0" };
  if (usertoken) h["usertoken"] = usertoken;
  if (extra) Object.assign(h, extra);
  return h;
}

async function fetchJson(url, extraHeaders = {}) {
  const r = await fetch(url, { headers: baseHeaders(extraHeaders) });
  if (!r.ok) throw new Error("HTTP " + r.status + " on " + url);
  return r.json();
}

// ---------- TMDB ----------
async function getTmdbInfo(tmdbId, mediaType) {
  const ep = mediaType === "movie" ? "movie" : "tv";
  const url = `${TMDB_BASE}/${ep}/${tmdbId}?api_key=${TMDB_API_KEY}&append_to_response=alternative_titles`;
  const d = await fetchJson(url);
  const title = d.title || d.name;
  const year = d.release_date ? d.release_date.substring(0, 4)
    : d.first_air_date ? d.first_air_date.substring(0, 4) : "";
  return {
    title,
    year,
    originalTitle: d.original_title || d.original_name || "",
    titles: tmdbTitles(d)
  };
}
function tmdbTitles(d) {
  const list = [d.title || d.name, d.original_title || d.original_name];
  const alt = d.alternative_titles ? (d.alternative_titles.titles || d.alternative_titles.results || []) : [];
  alt.forEach(a => {
    if (a && a.title && /^(IN|US|GB)$/.test(a.iso_3166_1 || "") && list.length < 12) list.push(a.title);
  });
  const out = [];
  list.forEach(t => { if (t && out.indexOf(t) < 0) out.push(t); });
  return out;
}

async function addSeasonInfo(info, tmdbId, season) {
  info.seasonTitles = [];
  try {
    const r = await fetch(`${TMDB_BASE}/tv/${tmdbId}/season/${season}?api_key=${TMDB_API_KEY}`);
    if (!r.ok) return;
    const d = await r.json();
    const name = String(d.name || "").trim();
    info.seasonYear = d.air_date ? String(d.air_date).substring(0, 4) : "";
    if (!name || /^season\s*\d+$/i.test(name)) return;
    const bare = name.replace(/^season\s*\d+\s*[:\-]?\s*/i, "").trim() || name;
    const variants = [info.title + " " + bare, bare, name];
    variants.forEach(t => {
      if (t && info.seasonTitles.indexOf(t) < 0) info.seasonTitles.push(t);
      if (t && info.titles.indexOf(t) < 0) info.titles.push(t);
    });
    log("TMDB season " + season + ": \"" + name + "\" (" + info.seasonYear + ")");
  } catch (e) {}
}

// ---------- Net52/TV endpoints ----------
async function search(query) {
  const url = `${BASE_URL}/search.php?s=${encodeURIComponent(query)}`;
  const d = await fetchJson(url);
  if (d.status !== "y") throw new Error("Search failed: " + (d.error || "unknown"));
  return d.searchResult || [];
}

async function getPost(id) {
  const url = `${BASE_URL}/post.php?id=${id}`;
  const d = await fetchJson(url);
  if (d.status !== "ok" && d.status !== "y") throw new Error("Post failed: " + (d.error || d.status));
  return d;
}

async function getEpisodes(seasonId) {
  let out = [];
  let page = 1;
  let hasNext = true;
  while (hasNext) {
    let url = `${BASE_URL}/episodes.php?id=${seasonId}`;
    if (page > 1) url += `&page=${page}`;
    const d = await fetchJson(url);
    if (!d.episodes) break;
    out = out.concat(d.episodes);
    if (d.nextPageShow === 1 && d.nextPage) page = d.nextPage;
    else hasNext = false;
  }
  return out;
}

async function getPlayer(id) {
  const url = `${BASE_URL}/player.php?id=${id}`;
  const d = await fetchJson(url);
  if (!d.video_link) throw new Error("No video_link in player response");
  return d;
}

// ---------- Smart selection (same logic as mobile) ----------
const SEL_TAG_RE = /^(hindi|english|tamil|telugu|malayalam|kannada|bengali|marathi|punjabi|gujarati|urdu|dubbed|dual audio|multi audio|\d{4}|season\s*\d+|s\d+|part\s*\d+)\b/i;
const SEL_STOP = { the: 1, a: 1, an: 1, and: 1, mtv: 1, netflix: 1, bbc: 1, hbo: 1, amazon: 1 };

function selClean(t) {
  t = String(t || "");
  let prev;
  do {
    prev = t;
    t = t.replace(/\s*[\(\[]([^\)\]]*)[\)\]]\s*$/, (m, inner) =>
      SEL_TAG_RE.test(inner.trim()) ? "" : m
    );
  } while (t !== prev);
  return t.replace(/[\s:\-]+season\s*\d+\s*$/i, "");
}
function selTokens(s) {
  s = String(s || "").toLowerCase();
  if (s.normalize) s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  s = s.replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  return s ? s.split(" ").filter(w => !SEL_STOP[w]) : [];
}
function selTitleScore(candTitle, wants) {
  const a = selTokens(selClean(candTitle));
  if (!a.length) return 0;
  let best = 0;
  for (const want of wants) {
    const b = selTokens(want);
    if (!b.length) continue;
    if (a.join(" ") === b.join(" ")) return 100;
    const inB = {}, seen = {};
    b.forEach(x => inB[x] = 1);
    let inter = 0;
    a.forEach(x => { if (inB[x] && !seen[x]) { inter++; seen[x] = 1; } });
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
  const pre = results.map(it => ({ it, s: selTitleScore(it.t, wants) }));
  pre.sort((x, y) => y.s - x.s);
  let top = pre.filter(x => x.s >= 40).slice(0, 8);
  if (!top.length) top = pre.slice(0, 4);

  const scored = await Promise.all(top.map(async x => {
    let post;
    try { post = await getPost(x.it.id); } catch (e) { return null; }
    const isM = post.type === "m" || (!post.type && !(post.season && post.season.length));
    if (isM !== isMovieType) {
      log("  skip \"" + x.it.t + "\" (wrong type)");
      return null;
    }
    const ts = Math.max(x.s, selTitleScore(post.title || "", wants));
    const iy = post.year || x.it.y;
    const wantYear = (!isMovieType && info.seasonYear) ? info.seasonYear : info.year;
    let score = ts + selYearBonus(iy, wantYear, isMovieType) + Math.round(langPriority(x.it.t) / 10);

    if (!isMovieType) {
      // season strings look like "Season 1 (13 EP)" -> parse number
      const has = (post.season || []).some(s => {
        const n = parseInt(String(s.s).replace(/^season\s*/i, ""), 10);
        return n === season;
      });
      if (!has) {
        log("  skip \"" + x.it.t + "\" (no season " + season + ")");
        return null;
      }
      score += 25;
    }

    const iyn = parseInt(iy, 10);
    const yearHit = !!iyn && (iyn === parseInt(info.year, 10) || iyn === parseInt(info.seasonYear, 10));
    const accepted = ts >= 70 || (ts >= 45 && yearHit);
    log("  candidate \"" + x.it.t + "\" title=" + ts + " year=" + iy + " score=" + score + (accepted ? "" : " (rejected)"));
    return accepted ? { item: x.it, post, score } : null;
  }));

  const ok = scored.filter(Boolean).sort((a, b) => b.score - a.score);
  return ok.length ? ok[0] : null;
}

async function pickMatch(results, info, isMovieType, season) {
  let pick = await selectBest(results, info, isMovieType, season);
  if (pick) return pick;

  const tried = {};
  tried[selTokens(info.title).join(" ")] = 1;
  const extra = (info.seasonTitles || []).concat([info.originalTitle]).concat((info.titles || []).slice(2, 4));
  for (const q of extra) {
    const key = selTokens(q).join(" ");
    if (!q || !key || tried[key]) continue;
    tried[key] = 1;
    log("No match yet, searching: \"" + q + "\"");
    let r2 = [];
    try { r2 = await search(q); } catch (e) {}
    pick = await selectBest(r2, info, isMovieType, season);
    if (pick) return pick;
  }
  throw new Error("No matching " + (isMovieType ? "movie" : "series") + " for \"" + info.title + "\"");
}

// ---------- HLS master -> pick best variant ----------
async function parseMasterPlaylist(masterUrl) {
  const r = await fetch(masterUrl, {
    headers: {
      "User-Agent": UA,
      "Referer": REFERER,
      "X-Requested-With": "NetmirrorNewTV v1.0"
    }
  });
  if (!r.ok) throw new Error("master playlist HTTP " + r.status);
  const text = await r.text();

  const variants = [];
  const audioTracks = [];
  const subs = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.TYPE === "AUDIO") {
        audioTracks.push({
          name: attrs.NAME || attrs.LANGUAGE || "audio",
          language: attrs.LANGUAGE || "",
          default: attrs.DEFAULT === "YES",
          uri: attrs.URI || ""
        });
      } else if (attrs.TYPE === "SUBTITLES") {
        subs.push({
          name: attrs.NAME || attrs.LANGUAGE || "sub",
          language: attrs.LANGUAGE || "",
          default: attrs.DEFAULT === "YES",
          uri: attrs.URI || ""
        });
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
      const nextUrl = (lines[i + 1] || "").trim();
      if (!nextUrl || nextUrl.startsWith("#")) continue;
      let w = 0, h = 0;
      if (attrs.RESOLUTION && attrs.RESOLUTION.indexOf("x") > 0) {
        const p = attrs.RESOLUTION.split("x");
        w = parseInt(p[0], 10);
        h = parseInt(p[1], 10);
      }
      variants.push({
        bw: parseInt(attrs.BANDWIDTH || "0", 10),
        w, h,
        url: new URL(nextUrl, masterUrl).href
      });
    }
  }

  // HLS "attribute-string" parser
  function parseAttrs(s) {
    const out = {};
    const re = /([A-Z0-9\-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) {
      let v = m[2];
      if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
      out[m[1]] = v;
    }
    return out;
  }

  return { variants, audioTracks, subs, masterUrl };
}

// ---------- Main getStreams ----------
async function getStreams(tmdbId, mediaType, season, episode) {
  await ensureToken();

  const info = await getTmdbInfo(tmdbId, mediaType);
  const isMovieType = mediaType === "movie";
  if (!isMovieType) await addSeasonInfo(info, tmdbId, season);
  log(`TMDB: "${info.title}" (${info.year}) [${isMovieType ? "Movie" : "Series"}]`);

  // Search (with normalize fallback)
  let results = await search(info.title).catch(() => []);
  if (!results.length) {
    const norm = normalizeTitleForSearch(info.title);
    log(`No results, trying normalized: "${norm}"`);
    results = await search(norm).catch(() => []);
  }
  log("Search results: " + results.length);

  const pick = await pickMatch(results, info, isMovieType, season);
  const { item, post } = pick;
  log(`Selected: "${item.t}" (${post.year}) type=${post.type}`);

  // Resolve content id
  let contentId;
  if (isMovieType) {
    contentId = post.main_id || item.id;
    log("Movie id: " + contentId);
  } else {
    const seasons = post.season || [];
    let seasonId = null;
    for (const s of seasons) {
      const n = parseInt(String(s.s).replace(/^season\s*/i, ""), 10);
      if (n === season) { seasonId = s.id; break; }
    }
    if (!seasonId) throw new Error("Season " + season + " not found");

    // Some posts include a preview page of episodes; otherwise fetch full list
    let episodes = (post.episodes || []).filter(e => e && e.ep && e.id);
    if (!episodes.length || episodes.some(e => e.ep === undefined)) {
      episodes = await getEpisodes(seasonId);
    }
    if (!episodes.length) throw new Error("No episodes for season " + season);

    const target = episodes.find(e => parseInt(String(e.ep).replace(/^E/i, ""), 10) === episode);
    if (!target) throw new Error("Episode " + episode + " not found");
    log("Episode: " + target.t + " (id=" + target.id + ")");
    contentId = target.id;
  }

  // Get signed video_link
  const player = await getPlayer(contentId);
  log("Video link: " + player.video_link.slice(0, 90) + "...");

  // Fetch master playlist to enumerate real variants + audio/subs
  const master = await parseMasterPlaylist(player.video_link);

  // Build subtitle track URLs (from master SUBTITLES group)
  const subtitles = master.subs.map(s => ({
    url: new URL(s.uri, player.video_link).href,
    language: s.name || s.language || "Unknown",
    default: s.default
  }));

  const streamHeaders = {
    Referer: REFERER,
    "User-Agent": UA,
    "X-Requested-With": "NetmirrorNewTV v1.0"
  };

  // If no variant list, fall back to master URL directly
  if (!master.variants.length) {
    return [{
      name: "Netflix",
      title: "Auto",
      quality: "Auto",
      url: player.video_link,
      headers: streamHeaders,
      subtitles
    }];
  }

  // One stream per quality, each pointing at the direct variant URL
  const sorted = master.variants.sort((a, b) => b.bw - a.bw);
  return sorted.map(v => {
    const label = v.h ? (v.h + "p") : (Math.round(v.bw / 1000) + "kbps");
    return {
      name: "Netflix",
      title: label,
      quality: label,
      url: v.url,
      headers: streamHeaders,
      subtitles
    };
  });
}

module.exports = { getStreams };