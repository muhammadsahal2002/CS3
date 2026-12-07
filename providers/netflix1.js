// netflix_tv.js – Netflix (nf) – TV Version with OTP & Audio Parsing
"use strict";

const TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
const TMDB_BASE = "https://api.themoviedb.org/3";

// Cloudflare Worker (per-IP token store)
const CF_URL = "https://nftoken.taharimbadhon27.workers.dev/";
const CF_KEY = "wx9am76cgk";

const BASE_URL = "https://tv.imgcdn.kim/newtv";
const SITE_ORIGIN = "https://tv.imgcdn.kim";
const REFERER = "https://net52.cc";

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

// ---------- State ----------
let usertoken = null;
let tokenFetchedAt = 0;
const TOKEN_TTL_MS = 30 * 60 * 1000;

function log(m) { console.log("[NetflixTV] " + m); }
function now() { return Date.now(); }
function getTimestamp() { return Math.floor(Date.now() / 1000); }

// ---------- Settings getter (Nuvio SCRAPER_SETTINGS) ----------
function getSetting(key, defaultVal) {
  try {
    const settings = globalThis.SCRAPER_SETTINGS || {};
    return settings[key] != null ? settings[key] : defaultVal;
  } catch (e) {
    return defaultVal;
  }
}

// ---------- Language & Search helpers ----------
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

// ---------- OTP Token Management ----------
async function cfLoad() {
  try {
    const r = await fetch(CF_URL, { headers: { "x-key": CF_KEY } });
    if (!r.ok) return null;
    const j = JSON.parse(await r.text());
    const rec = j.record || j;
    if (!rec || !rec.usertoken) return null;
    if (rec.expiry && rec.expiry <= now()) return null;
    const parts = String(rec.usertoken).split("::");
    if (parts.length < 3) return null;
    return rec;
  } catch (e) { return null; }
}

async function cfSave(rec) {
  try {
    await fetch(CF_URL, {
      method: "PUT",
      headers: { "x-key": CF_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(rec)
    });
    log("Token saved to CF");
  } catch (e) {}
}

async function exchangeOtp(otp) {
  const url = SITE_ORIGIN + "/newtv/otp.php";
  const headers = { ...DEFAULT_HEADERS, "otp": String(otp) };
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error("otp.php HTTP " + r.status);
  const j = await r.json();
  if (!j.usertoken) throw new Error("OTP exchange failed: " + (j.pub_msg || "invalid OTP"));
  return j;
}

function expiryFromToken(tok) {
  const parts = String(tok).split("::");
  if (parts.length >= 3 && /^\d{10}$/.test(parts[2])) {
    return Number(parts[2]) * 1000 + 12 * 3600 * 1000 - 5 * 60 * 1000;
  }
  return now() + 6 * 3600 * 1000;
}

async function ensureToken() {
  if (usertoken && (now() - tokenFetchedAt) < TOKEN_TTL_MS) return usertoken;

  const cf = await cfLoad();
  const settingOtp = getSetting("otp", "");
  const cleanedOtp = settingOtp ? String(settingOtp).trim() : null;

  if (cf && cf.usertoken && (!cleanedOtp || !cf.otp || cleanedOtp === String(cf.otp))) {
    usertoken = cf.usertoken;
    tokenFetchedAt = now();
    return usertoken;
  }

  if (!cleanedOtp) throw new Error("OTP is empty. Go to settings and enter the 6-digit code.");
  if (!/^\d{4,8}$/.test(cleanedOtp)) throw new Error("OTP must be numeric.");

  log("Exchanging OTP " + cleanedOtp + "...");
  const j = await exchangeOtp(cleanedOtp);
  usertoken = j.usertoken;
  tokenFetchedAt = now();
  await cfSave({ otp: cleanedOtp, usertoken, expiry: expiryFromToken(usertoken) });
  return usertoken;
}

// ---------- API Helpers ----------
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
  const year = d.release_date ? d.release_date.substring(0, 4) : (d.first_air_date ? d.first_air_date.substring(0, 4) : "");
  return { title, year, originalTitle: d.original_title || d.original_name || "", titles: tmdbTitles(d) };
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
    [info.title + " " + bare, bare, name].forEach(t => {
      if (t && info.seasonTitles.indexOf(t) < 0) info.seasonTitles.push(t);
      if (t && info.titles.indexOf(t) < 0) info.titles.push(t);
    });
  } catch (e) {}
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

// ---------- TV Site Endpoints ----------
async function search(query) {
  const url = `${BASE_URL}/search.php?s=${encodeURIComponent(query)}`;
  const d = await fetchJson(url);
  if (d.status !== "y") throw new Error("Search failed: " + (d.error || "unknown"));
  return d.searchResult || [];
}

async function searchWithFallback(originalTitle, year) {
  let results = await search(originalTitle).catch(() => []);
  if (results.length > 0) {
    if (year) {
      const filtered = results.filter(item => item.y === year);
      if (filtered.length > 0) return filtered;
    }
    return results;
  }
  const normalized = normalizeTitleForSearch(originalTitle);
  results = await search(normalized).catch(() => []);
  if (results.length === 0) return [];
  if (year) {
    const filtered = results.filter(item => item.y === year);
    if (filtered.length > 0) return filtered;
  }
  return results;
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

// ---------- Smart Selection ----------
const SEL_TAG_RE = /^(hindi|english|tamil|telugu|malayalam|kannada|bengali|marathi|punjabi|gujarati|urdu|dubbed|dual audio|multi audio|\d{4}|season\s*\d+|s\d+|part\s*\d+)\b/i;
const SEL_STOP = { the: 1, a: 1, an: 1, and: 1, mtv: 1, netflix: 1, bbc: 1, hbo: 1, amazon: 1 };

function selClean(t) {
  t = String(t || "");
  let prev;
  do {
    prev = t;
    t = t.replace(/\s*[\(\[]([^\)\]]*)[\)\]]\s*$/, (m, inner) => SEL_TAG_RE.test(inner.trim()) ? "" : m);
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
    if (isM !== isMovieType) return null;
    
    const ts = Math.max(x.s, selTitleScore(post.title || "", wants));
    const iy = post.year || x.it.y;
    const wantYear = (!isMovieType && info.seasonYear) ? info.seasonYear : info.year;
    let score = ts + selYearBonus(iy, wantYear, isMovieType) + Math.round(langPriority(x.it.t) / 10);
    
    if (!isMovieType) {
      const has = (post.season || []).some(s => {
        const n = parseInt(String(s.s).replace(/^season\s*/i, ""), 10);
        return n === season;
      });
      if (!has) return null;
      score += 25;
    }
    
    const iyn = parseInt(iy, 10);
    const yearHit = !!iyn && (iyn === parseInt(info.year, 10) || iyn === parseInt(info.seasonYear, 10));
    const accepted = ts >= 70 || (ts >= 45 && yearHit);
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
    let r2 = [];
    try { r2 = await search(q); } catch (e) {}
    pick = await selectBest(r2, info, isMovieType, season);
    if (pick) return pick;
  }
  throw new Error("No matching " + (isMovieType ? "movie" : "series") + " for \"" + info.title + "\"");
}

// ---------- HLS Master Playlist Parser ----------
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

async function parseMasterPlaylist(masterUrl) {
  const r = await fetch(masterUrl, {
    headers: { "User-Agent": UA, "Referer": REFERER, "X-Requested-With": "NetmirrorNewTV v1.0" }
  });
  if (!r.ok) throw new Error("Master playlist HTTP " + r.status);
  const text = await r.text();

  const variants = [];
  const audioTracks = [];
  const subs = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.TYPE === "SUBTITLES") {
        subs.push({
          name: attrs.NAME || attrs.LANGUAGE || "sub",
          language: attrs.LANGUAGE || "",
          default: attrs.DEFAULT === "YES",
          uri: attrs.URI || ""
        });
      } else if (attrs.TYPE === "AUDIO") {
        audioTracks.push({
          name: attrs.NAME || attrs.LANGUAGE || "audio",
          language: attrs.LANGUAGE || "",
          default: attrs.DEFAULT === "YES",
          uri: attrs.URI || ""
        });
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
      const nextUrl = (lines[i + 1] || "").trim();
      if (!nextUrl || nextUrl.startsWith("#")) continue;
      let h = 0;
      if (attrs.RESOLUTION && attrs.RESOLUTION.indexOf("x") > 0) {
        h = parseInt(attrs.RESOLUTION.split("x")[1], 10);
      }
      variants.push({
        bw: parseInt(attrs.BANDWIDTH || "0", 10),
        h,
        url: new URL(nextUrl, masterUrl).href
      });
    }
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

  const results = await searchWithFallback(info.title, info.year).catch(() => []);
  const pick = await pickMatch(results, info, isMovieType, season);
  const { item, post } = pick;
  log(`Selected: "${item.t}" (${post.year}) type=${post.type}`);

  let contentId;
  if (isMovieType) {
    contentId = post.main_id || item.id;
  } else {
    const seasons = post.season || [];
    let seasonId = null;
    for (const s of seasons) {
      const n = parseInt(String(s.s).replace(/^season\s*/i, ""), 10);
      if (n === season) { seasonId = s.id; break; }
    }
    if (!seasonId) throw new Error("Season " + season + " not found");

    let episodes = (post.episodes || []).filter(e => e && e.ep && e.id);
    if (!episodes.length) episodes = await getEpisodes(seasonId);
    
    const target = episodes.find(e => parseInt(String(e.ep).replace(/^E/i, ""), 10) === episode);
    if (!target) throw new Error("Episode " + episode + " not found");
    contentId = target.id;
  }

  const player = await getPlayer(contentId);
  const master = await parseMasterPlaylist(player.video_link);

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

  const streams = [];

  // Loop through video qualities (1080p, 720p, etc.)
  for (const v of master.variants) {
    const label = v.h ? `${v.h}p` : `${Math.round(v.bw / 1000)}kbps`;
    
    // If no separate audio tracks exist, fallback to default video stream
    if (master.audioTracks.length === 0) {
      streams.push({
        name: `Netflix [${label}]`,
        title: `Netflix - ${label}`,
        quality: label,
        url: v.url,
        headers: streamHeaders,
        subtitles
      });
    } else {
      // Loop through audio tracks (English, Hindi)
      for (const a of master.audioTracks) {
        if (!a.uri) continue;
        const audioUrl = new URL(a.uri, player.video_link).href;
        
        // Attach audio track to video stream
        const finalUrl = `${v.url}${v.url.includes('?') ? '&' : '?'}audio=${encodeURIComponent(audioUrl)}`;
        
        let lang = a.name || a.language || "Unknown";
        if (lang.toLowerCase() === 'eng') lang = 'English';
        if (lang.toLowerCase() === 'hin') lang = 'Hindi';

        streams.push({
          name: `Netflix [${label} ${lang}]`,
          title: `Netflix - ${label} (${lang})`,
          quality: label,
          url: finalUrl,
          headers: streamHeaders,
          subtitles
        });
      }
    }
  }

  return streams;
}

// ---------- Settings Schema ----------
async function onSettings() {
  return [
    { type: "header", label: "Netflix TV Configuration" },
    {
      type: "text",
      key: "otp",
      label: "OTP Code",
      description: "Enter the 6-digit OTP from https://tv.imgcdn.kim/newtv/. Cached per-IP.",
      defaultValue: ""
    }
  ];
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { getStreams, onSettings };
} else {
  global.getStreams = getStreams;
  global.onSettings = onSettings;
}