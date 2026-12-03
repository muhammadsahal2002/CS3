/**
 * movielinkbd — Nuvio plugin (QuickJS-safe)
 *
 * getStreams(tmdbId, mediaType, season, episode) → stream array
 *
 * Detail page lookup order:
 *   1. script#mlbdInlinePlayerData (encoded manifest, decoded here)
 *   2. Fallback: player iframe (#mlbdHdFrame or src*="/p/") → window.__PD2 JSON
 *
 * Link verification (only passing links are returned):
 *   - MP4 / direct: range request checks status and total size
 *   - HLS: playlist duration must be long enough, and three sampled segments
 *     (first, middle, last) must each be a real size (not a 1-second stub)
 *   - MP4 entries are listed before HLS entries
 *
 * Matches the CloudStream provider where verified from the smali:
 *   - mg token only applied when the CDN host contains "fsldownload"
 *   - quality 0 or missing → "Auto" (not "0p")
 *   - __PD2 master/mp4 used only when they start with "http"
 */

// ================= constants =================
const HUB_URL      = 'https://movielinkbd.com';
const FALLBACK_URL = 'https://uq7x4x.movielinkbd.de';
const TMDB_API_KEY = '1865f43a0549ca50d341dd9ab8b29f49';
const TMDB_BASE    = 'https://api.themoviedb.org/3';

const MIN_SCORE_TO_TRY    = 200;
const MAX_ATTEMPTS        = 6;
const FETCH_TIMEOUT_MS    = 20000;

// Verification thresholds
const VERIFY_MIN_SECONDS       = 300;               // HLS shorter than this is a preview
const VERIFY_SAMPLE_SEGMENTS   = 3;                 // segments sampled from each playlist
const VERIFY_MIN_SEGMENT_BYTES = 100 * 1024;        // a real segment is far larger than this
const VERIFY_MIN_MP4_BYTES     = 20 * 1024 * 1024;  // MP4 smaller than this is a preview

const BASE_HEADERS = {
  'sec-ch-ua':          '"Brave";v="155", "Chromium";v="155", "Not(A:Brand";v="24"',
  'sec-ch-ua-mobile':   '?1',
  'sec-ch-ua-platform': '"Android"',
  'Upgrade-Insecure-Requests': '1',
  'User-Agent':         'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36',
  'Accept':             'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Sec-GPC':            '1',
  'Sec-Fetch-Site':     'same-origin',
  'Sec-Fetch-Mode':     'navigate',
  'Sec-Fetch-User':     '?1',
  'Sec-Fetch-Dest':     'document',
  'Accept-Language':    'en-GB,en-US;q=0.9,en;q=0.8',
};

// ================= state =================
let resolvedBase = null;
let hpToken      = null;
const mgCache    = {};

// ================= utils =================
const log = (...a) => console.error('[mlbd]', ...a);
const trimOrNull = s => { if (s == null) return null; const t = String(s).trim(); return t || null; };
const urlEncode  = s => encodeURIComponent(s);
const CDN_STREAM_RE = /^(https?:\/\/([a-z0-9.-]+)\/p\/[A-Za-z0-9._%-]+)(\?.*)?$/i;
const ASIAN_LANGS = new Set(['ko','ja','zh','cn','th','tl','id','ms','hi','ta','te','bn','ml','kn','mr','pa','ur','vi']);
const ASIAN_COUNTRIES = new Set(['KR','JP','CN','TW','HK','TH','PH','ID','MY','IN','BD','PK','VN']);
const STOPWORDS = new Set(['the','a','an','of','and','or','in','on','at','to','for']);

// --- pure-JS base64 decoder (works in QuickJS) ---
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64ToBytes(str) {
  const clean = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  let buf = 0, bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '=') break;
    const v = B64_CHARS.indexOf(c);
    if (v < 0) continue;
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 0xff);
    }
  }
  return out;
}

function bytesToUtf8(bytes) {
  // QuickJS may not have TextDecoder in all builds — manual UTF-8 decode
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i++];
    if (b < 0x80) {
      out += String.fromCharCode(b);
    } else if (b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i++] & 0x3f));
    } else if (b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
    } else {
      const cp = ((b & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      const off = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (off >> 10), 0xdc00 + (off & 0x3ff));
    }
  }
  return out;
}

// --- fetch with timeout ---
async function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  if (controller) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    opts.signal = controller.signal;
  }
  try {
    const res = await fetch(url, opts);
    return res;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&ndash;/g, '–').replace(/&mdash;/g, '—')
    .replace(/\s+/g, ' ').trim();
}

function attrOf(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = tag.match(re);
  return m ? (m[1] || m[2] || m[3]) : null;
}

function findByClass(html, tagName, className) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*class\\s*=\\s*"[^"]*\\b${className}\\b[^"]*"[^>]*>`, 'gi');
  const tagRe  = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi');
  const out = [];
  let m;
  while ((m = openRe.exec(html)) !== null) {
    const openTag = m[0], bodyStart = m.index + openTag.length;
    let depth = 1, close = null, t;
    tagRe.lastIndex = bodyStart;
    while ((t = tagRe.exec(html)) !== null) {
      if (t[0].startsWith('</')) depth--;
      else if (!t[0].endsWith('/>')) depth++;
      if (depth === 0) { close = t; break; }
    }
    if (!close) continue;
    out.push({ open: openTag, inner: html.slice(bodyStart, close.index) });
    openRe.lastIndex = close.index + close[0].length;
  }
  return out;
}

function findAnchorByClass(inner, className) {
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(inner)) !== null) {
    if (new RegExp(`\\bclass\\s*=\\s*"[^"]*\\b${className}\\b`, 'i').test(m[1])) {
      return { attrs: m[1], inner: m[2] };
    }
  }
  return null;
}

function absoluteUrl(base, raw) {
  if (!raw) return null;
  try { return new URL(raw, base).toString(); } catch { return null; }
}

function tokenize(title) {
  return title
    .toLowerCase()
    .replace(/\(\d{4}\)/g, '')
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(t => t && !STOPWORDS.has(t) && !/^s\d+$/i.test(t) && !/^ep\d*/i.test(t));
}

function titleOverlap(a, b) {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  let common = 0;
  ta.forEach(t => { if (tb.has(t)) common++; });
  return { common, ta: ta.size, tb: tb.size };
}

function yearOf(item) {
  return Number((item.release_date || item.first_air_date || '').slice(0, 4)) || 0;
}
function titleOf(item) {
  return item.title || item.name || item.original_title || item.original_name || '';
}
function isAsian(item) {
  if (ASIAN_LANGS.has(item.original_language)) return true;
  const countries = item.origin_country || [];
  for (let i = 0; i < countries.length; i++) {
    if (ASIAN_COUNTRIES.has(countries[i])) return true;
  }
  return false;
}
function qualityName(q) {
  if (q >= 2160) return '4K';
  if (q > 0)     return `${q}p`;
  return 'Stream';
}

// ================= TMDB =================
async function tmdbDetailById(tmdbId, mediaType) {
  const url = `${TMDB_BASE}/${mediaType}/${tmdbId}?api_key=${TMDB_API_KEY}&append_to_response=external_ids`;
  const res = await fetchWithTimeout(url, { headers: { 'Accept': 'application/json' } }, 15000);
  if (!res.ok) throw new Error(`TMDB ${res.status}`);
  const data = await res.json();
  return {
    ...data,
    media_type: mediaType,
    imdb_id: data.external_ids && data.external_ids.imdb_id,
    _title:  titleOf(data),
    _year:   yearOf(data),
  };
}

// ================= HTTP (QuickJS-safe) =================
async function httpGet(url, extraHeaders = {}) {
  const headers = { ...BASE_HEADERS, ...extraHeaders };
  if (hpToken) headers['Cookie'] = 'mlbd_hp=' + hpToken;

  log('GET', url);
  let res;
  try {
    res = await fetchWithTimeout(url, { headers, redirect: 'follow' });
  } catch (e) {
    log('FETCH ERR', e.message || e);
    return { status: 0, url, text: '' };
  }

  let text = '';
  try {
    text = await res.text();
  } catch (e) {
    log('READ ERR', e.message || e);
    return { status: res.status, url: res.url || url, text: '' };
  }
  log('→', res.status, text.length + 'B');

  // Manual cookie extraction — QuickJS has no getSetCookie()
  const setCookie = res.headers.get('set-cookie') || res.headers.get('Set-Cookie');
  if (setCookie) {
    const mm = String(setCookie).match(/mlbd_hp=(?:"\s*\+\s*")?([0-9]+\.[0-9a-fA-F]+)/);
    if (mm && mm[1] !== hpToken) {
      hpToken = mm[1];
      return httpGet(url, extraHeaders);
    }
  }
  return { status: res.status, url: res.url || url, text };
}

async function httpGetHtml(url, extraHeaders = {}) {
  const r = await httpGet(url, extraHeaders);
  if (r.status === 0) throw new Error(`fetch failed: ${url}`);
  if (r.status === 403 && r.text.indexOf('This bucket cannot be viewed') >= 0)
    throw new Error(`R2 403: ${url}`);
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${url}`);
  if (r.text.indexOf('cf-turnstile') >= 0) throw new Error(`Turnstile: ${url}`);
  return { html: r.text, base: r.url };
}

async function resolveBase() {
  if (resolvedBase) return resolvedBase;
  try {
    const r = await httpGet(HUB_URL);
    if (r.status === 200) {
      const m = r.text.match(/href="(https?:\/\/[^"]*movielinkbd\.li[^"]*)"/i);
      if (m) {
        const u = new URL(m[1]);
        resolvedBase = u.protocol + '//' + u.host;
        log('resolved base:', resolvedBase);
        return resolvedBase;
      }
    }
  } catch (e) { log('hub resolve failed:', e.message || e); }
  resolvedBase = FALLBACK_URL;
  log('fallback base:', resolvedBase);
  return resolvedBase;
}

// ================= search =================
function typeFromUrl(url) {
  if (url.indexOf('/series/') >= 0 || url.indexOf('/anime/') >= 0) return 'TvSeries';
  if (url.indexOf('/drama/') >= 0) return 'AsianDrama';
  return 'Movie';
}

function parseMovieCards(html, pageBase) {
  const cards = findByClass(html, 'div', 'movie-card');
  log('cards found:', cards.length);
  const out = [], seen = new Set();
  for (let i = 0; i < cards.length; i++) {
    const inner = cards[i].inner;
    const titleA = findAnchorByClass(inner, 'title');
    if (!titleA) continue;
    const rawHref = attrOf('<a ' + titleA.attrs + '>', 'href');
    const title   = trimOrNull(stripTags(titleA.inner));
    if (!rawHref || !title) continue;
    const href = absoluteUrl(pageBase, rawHref);
    if (!href || seen.has(href)) continue;
    seen.add(href);
    const imgM     = inner.match(/<img\b[^>]*data-src="([^"]+)"/i);
    const qualityM = inner.match(/<span class="quality"[^>]*>([\s\S]*?)<\/span>/i);
    const langM    = inner.match(/<span class="language"[^>]*>([\s\S]*?)<\/span>/i);
    const ratingM  = inner.match(/rating-badge"[^>]*>[^0-9]*([0-9]+(?:\.[0-9]+)?)/i);
    out.push({
      title, url: href,
      poster:   imgM ? absoluteUrl(pageBase, imgM[1]) : null,
      quality:  qualityM ? trimOrNull(stripTags(qualityM[1])) : null,
      language: langM    ? trimOrNull(stripTags(langM[1]))    : null,
      rating:   ratingM  ? parseFloat(ratingM[1])             : null,
      type: typeFromUrl(href),
    });
  }
  return out;
}

async function mlinkSearch(query) {
  const base = await resolveBase();
  const url  = base + '/search?q=' + urlEncode(query.trim());
  const { html } = await httpGetHtml(url, { 'Referer': base + '/' });
  return parseMovieCards(html, base);
}

// ================= rank =================
function rankCandidates(results, tmdbItem, opts) {
  opts = opts || {};
  const tYear   = yearOf(tmdbItem);
  const tType   = tmdbItem.media_type === 'tv' ? 'tv' : 'movie';
  const tAsian  = isAsian(tmdbItem);
  const tTitle  = titleOf(tmdbItem);
  const preferDrama = opts.drama === true || (opts.drama !== false && tAsian);

  return results.map(r => {
    let score = 0;
    const yMatch = r.title.match(/\((\d{4})\)/);
    const rYear  = yMatch ? Number(yMatch[1]) : 0;
    if (tYear && rYear === tYear)                    score += 1000;
    else if (tYear && Math.abs(rYear - tYear) <= 1)  score += 300;
    else if (tYear && rYear)                         score -= 150;

    const ov = titleOverlap(r.title, tTitle);
    if (ov.common === 0)                             score -= 500;
    else if (ov.common === ov.ta && ov.common === ov.tb) score += 500;
    else if (ov.common >= 2)                         score += 200;
    else if (ov.common === 1 && (ov.ta === 1 || ov.tb === 1)) score += 100;
    else                                             score += 50;

    if (tType === 'movie' && r.type === 'Movie')                     score += 200;
    if (tType === 'tv'    && r.type === 'TvSeries')                  score += 200;
    if (tType === 'tv'    && preferDrama && r.type === 'AsianDrama') score += 300;
    if (tType === 'movie' && r.type !== 'Movie')                     score -= 200;
    if (tType === 'tv'    && r.type === 'Movie')                     score -= 150;

    return Object.assign({}, r, { _score: score });
  }).sort((a, b) => b._score - a._score);
}

// ================= decode manifest (32-bit, no BigInt) =================
function decodeManifest(scriptInner, seedAttr, repeatAttr) {
  if (!seedAttr) return scriptInner;

  // 32-bit LCG — JS Numbers are safe up to 2^53, constants fit
  const MUL = 0x41C64E6D;
  const INC = 0x3039;
  const MASK = 0xFFFFFFFF;

  let x = parseInt(seedAttr, 16) >>> 0;
  const repeat = parseInt(repeatAttr || '0', 10) || 0;

  for (let i = 0; i < repeat; i++) {
    // Multiply in two halves to avoid precision loss
    const lo = (x & 0xffff) * MUL;
    const hi = ((x >>> 16) * MUL) & 0xffff;
    x = (((hi << 16) >>> 0) + lo + INC) & MASK;
  }

  const bytes = base64ToBytes(scriptInner.trim());
  for (let i = 0; i < bytes.length; i++) {
    const lo = (x & 0xffff) * MUL;
    const hi = ((x >>> 16) * MUL) & 0xffff;
    x = (((hi << 16) >>> 0) + lo + INC) & MASK;
    const key = (x >>> 16) & 0xFF;
    bytes[i] = (bytes[i] ^ key) & 0xff;
  }
  return bytesToUtf8(bytes);
}

// ================= mg token =================
async function mgToken(host, base) {
  const nowSec = Math.floor(Date.now() / 1000);
  const cached = mgCache[host];
  if (cached && cached.expiresAtSec > nowSec) return cached.value;
  try {
    const r = await httpGet('https://' + host + '/g', {
      'Origin': base, 'Referer': base + '/', 'Accept': 'application/json',
    });
    if (r.status !== 200) { log('mgToken(' + host + ') ' + r.status); return null; }
    const json = JSON.parse(r.text);
    if (!json.ok || !json.g) return null;
    const prefix = json.g.indexOf('.') >= 0 ? json.g.split('.')[0] : json.g;
    const expiresAtSec = Number(prefix) - 600 || (nowSec + 1800);
    mgCache[host] = { value: json.g, expiresAtSec };
    return json.g;
  } catch (e) { log('mgToken(' + host + ') failed: ' + (e.message || e)); return null; }
}

// Smali behaviour: the mg token is only added when the CDN host contains "fsldownload"
// (case-insensitive). Every other link is returned unchanged.
async function withMgToken(link, base) {
  const m = link.match(CDN_STREAM_RE);
  if (!m) return link;
  if (link.indexOf('mg=') >= 0) return link;
  const prefix = m[1], host = m[2], qs = m[3];
  if (host.toLowerCase().indexOf('fsldownload') < 0) return link;
  const token = await mgToken(host, base);
  if (!token) return link;
  const mg = 'mg=' + urlEncode(token);
  const query = (qs || '').replace(/^\?/, '');
  return prefix + '?' + (query ? mg + '&' + query : mg);
}

// ================= player data: inline manifest =================
// Reads script#mlbdInlinePlayerData and decodes it. Returns parsed object or null.
function readInlineManifest(html) {
  const scriptM = html.match(/<script\b[^>]*id="mlbdInlinePlayerData"[^>]*>([\s\S]*?)<\/script>/i);
  if (!scriptM) {
    log('  WARN: no mlbdInlinePlayerData script');
    return null;
  }
  const openTag = scriptM[0].slice(0, scriptM[0].indexOf('>') + 1);
  const seed = attrOf(openTag, 'data-s');
  const rep  = attrOf(openTag, 'data-r');
  log('  manifest seed:', seed ? 'yes' : 'no', '| repeat:', rep || '0');
  try {
    const decoded = decodeManifest(scriptM[1], seed, rep);
    log('  manifest decoded:', decoded.length + 'B');
    return JSON.parse(decoded);
  } catch (e) {
    log('  manifest decode FAILED:', e.message || e);
    return null;
  }
}

// ================= player data: fallback iframe (window.__PD2) =================
// Brace-matched, string-aware extraction of the object assigned to window.__PD2
function extractPD2(html) {
  const key = html.indexOf('window.__PD2');
  if (key < 0) return null;
  const start = html.indexOf('{', key);
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, i + 1)); }
        catch (e) { log('  __PD2 JSON parse failed: ' + (e.message || e)); return null; }
      }
    }
  }
  return null;
}

// Converts __PD2 episodes into the same blob format used by the inline path.
// Matches the smali's linksOf: a URL is used only if it starts with "http".
function episodesFromPD2(pd) {
  const out = [];
  const eps = (pd && pd.episodes) || [];
  for (let i = 0; i < eps.length; i++) {
    const ep = eps[i];
    const links = [];
    if (typeof ep.master === 'string' && ep.master.indexOf('http') === 0) {
      links.push('0|HLS Auto|' + ep.master);
    }
    if (typeof ep.mp4 === 'string' && ep.mp4.indexOf('http') === 0) {
      links.push('0|MP4 Original|' + ep.mp4);
    }
    if (!links.length) continue;
    out.push({
      name:   trimOrNull(ep.label) || ('Episode ' + (i + 1)),
      season: (typeof ep.season === 'number') ? ep.season : 1,
      number: (typeof ep.number === 'number') ? ep.number : (i + 1),
      data:   links.join('\n'),
    });
  }
  return out;
}

// Fetches the player iframe from the detail page and reads window.__PD2 from it
async function episodesFromFrame(detailHtml, detailUrl) {
  const tagM = detailHtml.match(/<iframe\b[^>]*(?:id="mlbdHdFrame"|src="[^"]*\/p\/[^"]*"|src='[^']*\/p\/[^']*')[^>]*>/i);
  if (!tagM) {
    log('  no player iframe on detail page');
    return [];
  }
  const src = absoluteUrl(detailUrl, attrOf(tagM[0], 'src'));
  if (!src) return [];
  log('  player frame:', src);

  const r = await httpGet(src, { 'Referer': detailUrl, 'Sec-Fetch-Dest': 'iframe' });
  log('  frame status:', r.status, r.text.length + 'B');

  const pd = extractPD2(r.text);
  if (!pd) {
    log('  window.__PD2 not found or not parsed');
    return [];
  }
  const eps = episodesFromPD2(pd);
  log('  episodes from __PD2:', eps.length);
  return eps;
}

// ================= detail =================
function episodesFromManifest(player) {
  const episodes = [];
  const epArr = (player && player.episodes) || [];
  log('  episodes in manifest:', epArr.length);
  for (let i = 0; i < epArr.length; i++) {
    const ep = epArr[i];
    const links = [];
    const sources = ep.sources || [];
    for (let j = 0; j < sources.length; j++) {
      const src = sources[j];
      const su = trimOrNull(src.url);
      if (!su || su.indexOf('http') !== 0) continue;
      const q   = Number(src.quality) || 0;
      const ql  = trimOrNull(src.quality_label) || qualityName(q);
      const aud = trimOrNull(src.audio);
      const label = [ql, aud].filter(Boolean).join(' • ');
      links.push(q + '|' + label + '|' + su);
    }
    if (!links.length) continue;
    episodes.push({
      name:   trimOrNull(ep.label) || ('Episode ' + (i + 1)),
      season: (typeof ep.season === 'number') ? ep.season : 1,
      number: (typeof ep.number === 'number') ? ep.number : (i + 1),
      data:   links.join('\n'),
    });
  }
  return episodes;
}

async function loadDetail(url) {
  const base = await resolveBase();
  let fixedUrl = url;
  try {
    const u = new URL(url);
    if (u.host.indexOf('movielinkbd') >= 0) {
      const bu = new URL(base);
      fixedUrl = bu.protocol + '//' + bu.host + u.pathname + u.search;
    }
  } catch {}

  log('loading detail:', fixedUrl);
  const { html } = await httpGetHtml(fixedUrl, { 'Referer': base + '/' });
  log('  detail page:', html.length + 'B');

  // 1) Inline manifest
  const player = readInlineManifest(html);
  let episodes = episodesFromManifest(player);

  // 2) Fallback: player iframe → window.__PD2
  if (!episodes.length) {
    log('  no episodes from inline manifest, trying player iframe');
    try {
      episodes = await episodesFromFrame(html, fixedUrl);
    } catch (e) {
      log('  iframe fallback failed: ' + (e.message || e));
      episodes = [];
    }
  }

  // Title
  let title = null;
  const h1m = html.match(/<div[^>]*class="movie-info-view"[^>]*>[\s\S]*?<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1m) title = trimOrNull(stripTags(h1m[1]));
  if (!title && player) title = trimOrNull(player.title);
  log('  title:', title);

  episodes.sort((a, b) => (a.season - b.season) || (a.number - b.number));
  log('  usable episodes:', episodes.length);

  return { title, url: fixedUrl, type: typeFromUrl(fixedUrl), episodes };
}

// ================= stream verification =================
function verdict(ok, reason) { return { ok, reason }; }

// Headers used for playback checks. Referer matches the smali's loadLinks.
function streamHeaders(referer) {
  return { 'User-Agent': BASE_HEADERS['User-Agent'], 'Referer': referer };
}

// Full-body text fetch (used for playlists)
async function fetchText(url, headers) {
  const res = await fetchWithTimeout(url, { headers, redirect: 'follow' }, 15000);
  const text = res.status < 400 ? await res.text() : '';
  return { status: res.status, url: res.url || url, text };
}

// Range request for the first 1 KB. Reads text only when the response looks like a playlist.
async function rangeStatus(url, headers) {
  const res = await fetchWithTimeout(url, {
    headers: Object.assign({}, headers, { 'Range': 'bytes=0-1023' }),
    redirect: 'follow',
  }, 12000);
  const type = (res.headers.get('content-type') || '').toLowerCase();
  const cr   = res.headers.get('content-range') || '';
  const total = Number((cr.match(/\/(\d+)\s*$/) || [])[1]) || 0;
  const maybeText = /mpegurl|text\//.test(type) || (total > 0 && total < 2097152) || /\.m3u8/i.test(url);
  let isPlaylist = false;
  if (maybeText && res.status < 400) {
    const sniff = await res.text();
    isPlaylist = sniff.indexOf('#EXTM3U') >= 0;
  } else {
    try { if (res.body && res.body.cancel) res.body.cancel(); } catch (e) {}
  }
  return { status: res.status, type, total, isPlaylist };
}

// Downloads one segment and returns its real byte size.
async function segmentBytes(url, headers) {
  const res = await fetchWithTimeout(url, { headers, redirect: 'follow' }, 15000);
  if (res.status !== 200 && res.status !== 206) return { status: res.status, bytes: 0 };
  let bytes = Number(res.headers.get('content-length')) || 0;
  try {
    const buf = await res.arrayBuffer();
    bytes = buf.byteLength;
  } catch (e) {}
  return { status: res.status, bytes };
}

// Parses an M3U8 text. Returns total seconds, segment URLs, first variant URL.
function parseM3u8(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  let seconds = 0, variant = null;
  const segUrls = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.indexOf('#EXT-X-STREAM-INF') === 0) {
      for (let j = i + 1; j < lines.length; j++) {
        const nxt = lines[j].trim();
        if (nxt && nxt[0] !== '#') { if (!variant) variant = absoluteUrl(baseUrl, nxt); break; }
      }
    } else if (line.indexOf('#EXTINF') === 0) {
      seconds += parseFloat(line.slice(8)) || 0;
      for (let j = i + 1; j < lines.length; j++) {
        const nxt = lines[j].trim();
        if (nxt && nxt[0] !== '#') { segUrls.push(absoluteUrl(baseUrl, nxt)); break; }
      }
    }
  }
  return { seconds, segUrls, variant };
}

// Checks duration, then downloads a few spread-out segments and checks their real size.
async function verifyHlsPlaylist(text, baseUrl, headers) {
  let parsed = parseM3u8(text, baseUrl);
  if (!parsed.segUrls.length && parsed.variant) {
    const v = await fetchText(parsed.variant, headers);
    if (v.status !== 200 || v.text.indexOf('#EXTM3U') < 0) return verdict(false, 'variant HTTP ' + v.status);
    parsed = parseM3u8(v.text, v.url);
  }
  if (!parsed.segUrls.length) return verdict(false, 'no segments in playlist');

  const secs = Math.round(parsed.seconds);
  if (secs < VERIFY_MIN_SECONDS) {
    return verdict(false, 'only ' + secs + 's (' + parsed.segUrls.length + ' segment(s))');
  }

  // Sample first, middle and last segment
  const n = parsed.segUrls.length;
  const picks = [];
  for (let k = 0; k < VERIFY_SAMPLE_SEGMENTS; k++) {
    const idx = n === 1 ? 0 : Math.floor((k * (n - 1)) / (VERIFY_SAMPLE_SEGMENTS - 1));
    if (picks.indexOf(idx) < 0) picks.push(idx);
  }
  for (let p = 0; p < picks.length; p++) {
    const seg = await segmentBytes(parsed.segUrls[picks[p]], headers);
    if (seg.status !== 200 && seg.status !== 206) {
      return verdict(false, 'segment ' + picks[p] + ' HTTP ' + seg.status);
    }
    if (seg.bytes < VERIFY_MIN_SEGMENT_BYTES) {
      return verdict(false, 'segment ' + picks[p] + ' only ' + Math.round(seg.bytes / 1024) + ' KB');
    }
  }
  return verdict(true, secs + 's, ' + n + ' segments, sizes OK');
}

async function verifyLink(link, referer) {
  const headers = streamHeaders(referer);
  const first = await rangeStatus(link, headers);
  if (first.status !== 200 && first.status !== 206) return verdict(false, 'HTTP ' + first.status);

  if (first.isPlaylist) {
    const pl = await fetchText(link, headers);
    if (pl.status !== 200 || pl.text.indexOf('#EXTM3U') < 0) return verdict(false, 'playlist HTTP ' + pl.status);
    return verifyHlsPlaylist(pl.text, pl.url, headers);
  }

  if (first.total && first.total < VERIFY_MIN_MP4_BYTES) {
    return verdict(false, 'file only ' + Math.round(first.total / 1048576) + ' MB');
  }
  return verdict(true, first.total ? Math.round(first.total / 1048576) + ' MB' : 'size unknown');
}

// Runs verification on each link. Returns only the links that passed.
async function verifyLinks(links) {
  const good = [];
  for (let i = 0; i < links.length; i++) {
    const l = links[i];
    try {
      const v = await verifyLink(l.url, l.referer);
      log('  verify ' + l.label + ': ' + (v.ok ? 'OK' : 'FAIL') + ' (' + v.reason + ')');
      if (v.ok) {
        l.verifyNote = v.reason;
        good.push(l);
      }
    } catch (e) {
      log('  verify ' + l.label + ': error ' + (e.message || e));
    }
  }
  return good;
}

// ================= link generation =================
// Matches the smali's loadLinks: type is M3U8 only when the URL contains ".m3u8".
async function generateLinks(blob) {
  const base = await resolveBase();
  const out = [];
  const lines = blob.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i].split('|');
    if (parts.length < 3) continue;
    const q = parts[0], label = parts[1], rawLink = parts.slice(2).join('|');
    const link = await withMgToken(rawLink, base);
    const type = link.indexOf('.m3u8') >= 0 ? 'HLS' : 'VIDEO';
    out.push({ quality: q, label, url: link, type, referer: base + '/', verifyNote: null });
  }
  // Direct files first, then HLS
  out.sort((a, b) => (a.type === 'VIDEO' ? 0 : 1) - (b.type === 'VIDEO' ? 0 : 1));
  return out;
}

// ================= pick episode =================
function pickEpisode(episodes, mediaType, seasonNum, episodeNum) {
  if (!episodes || !episodes.length) return null;
  if (mediaType === 'movie') return episodes[0];

  const s = Number(seasonNum);
  const e = Number(episodeNum);

  let hit = null;
  for (let i = 0; i < episodes.length; i++) {
    if (Number(episodes[i].season) === s && Number(episodes[i].number) === e) {
      hit = episodes[i]; break;
    }
  }
  if (hit) return hit;

  const seasonEps = episodes.filter(x => Number(x.season) === s);
  if (seasonEps.length) {
    seasonEps.sort((a, b) =>
      Math.abs(Number(a.number) - e) - Math.abs(Number(b.number) - e));
    return seasonEps[0];
  }
  episodes.sort((a, b) =>
    Math.abs(Number(a.season) - s) - Math.abs(Number(b.season) - s) ||
    Math.abs(Number(a.number) - e) - Math.abs(Number(b.number) - e));
  return episodes[0];
}

// ================= try one =================
async function tryOneCandidate(card, tmdbDetails, mediaType, seasonNum, episodeNum) {
  log('── try candidate: "' + card.title + '" (score ' + card._score + ') ──');
  let detail;
  try {
    detail = await loadDetail(card.url);
  } catch (e) {
    log('  ✗ detail fetch failed: ' + (e.message || e));
    return null;
  }
  if (!detail.episodes.length) {
    log('  ✗ no episodes');
    return null;
  }
  const target = pickEpisode(detail.episodes, mediaType, seasonNum, episodeNum);
  if (!target) { log('  ✗ no usable episode'); return null; }
  log('  → S' + target.season + 'E' + target.number + ' — "' + target.name + '"');

  let links;
  try {
    links = await generateLinks(target.data);
  } catch (e) {
    log('  ✗ link gen failed: ' + (e.message || e));
    return null;
  }
  if (!links.length) { log('  ✗ no links'); return null; }

  // Only links that pass verification are kept. If none pass, try the next candidate.
  const verified = await verifyLinks(links);
  if (!verified.length) {
    log('  ✗ no link passed verification');
    return null;
  }

  log('  ✓ ' + verified.length + ' verified stream(s)');
  return { detail, target, links: verified, card };
}

// ================= controller =================
async function getStreams(tmdbId, mediaType, seasonNum, episodeNum) {
  mediaType  = mediaType || 'movie';
  seasonNum  = Number(seasonNum)  || 1;
  episodeNum = Number(episodeNum) || 1;

  console.log('\n[MovieLinkBD] ═══ TMDB ' + tmdbId + ' (' + mediaType + ') S' + seasonNum + 'E' + episodeNum + ' ═══');

  // 1. TMDB
  let details;
  try {
    details = await tmdbDetailById(tmdbId, mediaType);
  } catch (e) {
    console.log('[MovieLinkBD] TMDB failed: ' + (e.message || e));
    return [];
  }
  console.log('[MovieLinkBD] TMDB: "' + details._title + '" (' + details._year + ')');

  // 2. Search
  const queries = [details._title];
  if (details.original_title && details.original_title !== details._title) {
    queries.push(details.original_title);
  }
  let cards = [];
  for (let i = 0; i < queries.length; i++) {
    try {
      const found = await mlinkSearch(queries[i]);
      console.log('[MovieLinkBD] Search "' + queries[i] + '" → ' + found.length + ' card(s)');
      if (found.length) { cards = found; break; }
    } catch (e) {
      console.log('[MovieLinkBD] Search "' + queries[i] + '" failed: ' + (e.message || e));
    }
  }
  if (!cards.length) return [];

  // 3. Rank
  const ranked = rankCandidates(cards, details, {});
  console.log('[MovieLinkBD] Ranking:');
  for (let i = 0; i < Math.min(8, ranked.length); i++) {
    const r = ranked[i];
    console.log('  ' + (i === 0 ? '→' : ' ') + ' [' + i + '] ' + r.title + ' | ' + r.type + ' | ' + r._score);
  }

  // 4. Attempt list
  const attemptList = ranked.filter(r => r._score >= MIN_SCORE_TO_TRY);
  if (attemptList.length < 3) {
    for (let i = 0; i < Math.min(3, ranked.length); i++) {
      if (attemptList.indexOf(ranked[i]) < 0) attemptList.push(ranked[i]);
    }
  }
  const toTry = attemptList.slice(0, MAX_ATTEMPTS);
  console.log('[MovieLinkBD] Trying ' + toTry.length + ' candidate(s)');

  // 5. Iterate
  let result = null;
  for (let i = 0; i < toTry.length; i++) {
    result = await tryOneCandidate(toTry[i], details, mediaType, seasonNum, episodeNum);
    if (result) break;
  }
  if (!result) { console.log('[MovieLinkBD] ✗ all candidates failed'); return []; }

  // 6. Nuvio output
  const { detail, target, links, card } = result;
  console.log('[MovieLinkBD] ✓ "' + card.title + '" S' + target.season + 'E' + target.number);

  const showLabel = mediaType === 'tv'
    ? details._title + ' S' + target.season + 'E' + target.number
    : details._title;

  return links.map(l => {
    const q = Number(l.quality) || 0;
    const note = l.verifyNote ? ' (' + l.verifyNote + ')' : '';
    return {
      name:      'MovieLinkBD',
      title:     showLabel + ' — ' + l.label + note,
      url:       l.url,
      quality:   q > 0 ? q + 'p' : 'Auto',
      headers:   streamHeaders(l.referer),
      subtitles: [],
      provider:  'movielinkbd',
    };
  });
}

// ================= exports =================
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getStreams };
}
if (typeof globalThis !== 'undefined') {
  globalThis.getStreams = getStreams;
}