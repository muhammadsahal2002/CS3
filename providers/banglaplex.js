// banglaplex.js - BanglaPlex for Nuvio (ported from the CloudStream Kotlin provider)
// Ported: search, page parsing, PasteURL / PasteTot, StreamHG (+ Vibuxer), GDFlix (Pixeldrain + Cloud R2).
// [SKIPPED] other hosts that CloudStream's built-in loadExtractor handles (Streamtape, Dood, ...).
"use strict";

// ====== EDIT IF NEEDED ======
var MAIN_URL = "https://banglaplex.biz";
var TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
// =============================

var TMDB_BASE = "https://api.themoviedb.org/3";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function log(m) { console.log("[BanglaPlex] " + m); }

// =========================================================================
// Mini HTML parser + selector engine (QuickJS has no DOM / jsoup)
// =========================================================================
var VOID = { area:1, base:1, br:1, col:1, embed:1, hr:1, img:1, input:1, link:1, meta:1, param:1, source:1, track:1, wbr:1 };

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, function(m, e) {
    if (e[0] === "#") {
      var n = (e[1] === "x" || e[1] === "X") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return isNaN(n) ? m : String.fromCodePoint(n);
    }
    var map = { amp:"&", lt:"<", gt:">", quot:'"', apos:"'", nbsp:" " };
    return map[e] !== undefined ? map[e] : m;
  });
}

function parseHtml(html) {
  var root = { tag: "#root", attrs: {}, children: [], parent: null };
  var cur = root;
  var re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!doctype[^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)|</gi;
  var m;
  while ((m = re.exec(html)) !== null) {
    if (m[4] !== undefined) { cur.children.push({ text: m[4], parent: cur }); continue; }
    if (!m[2]) continue;
    var tag = m[2].toLowerCase();
    if (m[1] === "/") {
      var n = cur;
      while (n && n.tag !== tag) n = n.parent;
      if (n && n.parent) cur = n.parent;
      continue;
    }
    var attrs = {};
    var ar = /([^\s=\/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g, am;
    while ((am = ar.exec(m[3] || "")) !== null) {
      var v = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : (am[4] !== undefined ? am[4] : ""));
      attrs[am[1].toLowerCase()] = decodeEntities(v);
    }
    var el = { tag: tag, attrs: attrs, children: [], parent: cur };
    cur.children.push(el);
    if (tag === "script" || tag === "style") {
      var end = html.toLowerCase().indexOf("</" + tag, re.lastIndex);
      if (end < 0) end = html.length;
      el.children.push({ text: html.slice(re.lastIndex, end), parent: el, raw: true });
      var close = html.indexOf(">", end);
      re.lastIndex = close < 0 ? html.length : close + 1;
      continue;
    }
    var selfClose = /\/\s*$/.test(m[3] || "");
    if (!VOID[tag] && !selfClose) cur = el;
  }
  return root;
}

function elementChildren(el) { return el.children.filter(function(c) { return c.tag; }); }
function textOf(n) {
  if (n.text !== undefined) return n.raw ? "" : n.text;
  return n.children.map(textOf).join("");
}
function text(el) { return decodeEntities(textOf(el)).replace(/\s+/g, " ").trim(); }
function dataOf(el) { return el.children.map(function(c) { return c.text || ""; }).join(""); }
function attr(el, name) { return (el && el.attrs && el.attrs[name]) || ""; }
function nextElementSibling(el) {
  var sibs = elementChildren(el.parent);
  var i = sibs.indexOf(el);
  return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
}

function splitTop(s, sep) {
  var out = [], depth = 0, q = "", buf = "";
  for (var i = 0; i < s.length; i++) {
    var c = s[i];
    if (q) { buf += c; if (c === q) q = ""; continue; }
    if (c === "'" || c === '"') { q = c; buf += c; continue; }
    if (c === "[") depth++;
    if (c === "]") depth--;
    if (depth === 0 && ((sep === "," && c === ",") || (sep === " " && /\s/.test(c)))) {
      if (buf.trim()) out.push(buf.trim());
      buf = ""; continue;
    }
    buf += c;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

function parseCompound(s) {
  var c = { tag: null, id: null, classes: [], attrs: [] };
  var re = /^([a-zA-Z][a-zA-Z0-9-]*)|#([\w-]+)|\.([\w-]+)|\[\s*([\w-]+)\s*(?:([*^$]?=)\s*(?:'([^']*)'|"([^"]*)"|([^\]\s]*)))?\s*\]/g, m;
  while ((m = re.exec(s)) !== null) {
    if (m[1]) c.tag = m[1].toLowerCase();
    else if (m[2]) c.id = m[2];
    else if (m[3]) c.classes.push(m[3]);
    else if (m[4]) c.attrs.push({ name: m[4].toLowerCase(), op: m[5] || null, val: m[6] !== undefined ? m[6] : (m[7] !== undefined ? m[7] : (m[8] || "")) });
  }
  return c;
}

function compoundMatches(el, c) {
  if (c.tag && el.tag !== c.tag) return false;
  if (c.id && attr(el, "id") !== c.id) return false;
  if (c.classes.length) {
    var have = attr(el, "class").split(/\s+/);
    for (var i = 0; i < c.classes.length; i++) if (have.indexOf(c.classes[i]) < 0) return false;
  }
  for (var j = 0; j < c.attrs.length; j++) {
    var a = c.attrs[j];
    if (!(a.name in el.attrs)) return false;
    var v = el.attrs[a.name];
    if (a.op === "=" && v !== a.val) return false;
    if (a.op === "*=" && v.indexOf(a.val) < 0) return false;
    if (a.op === "^=" && v.indexOf(a.val) !== 0) return false;
    if (a.op === "$=" && (v.length < a.val.length || v.slice(v.length - a.val.length) !== a.val)) return false;
  }
  return true;
}

function groupMatches(el, comps) {
  var i = comps.length - 1;
  if (!compoundMatches(el, comps[i])) return false;
  var node = el.parent;
  i--;
  while (i >= 0) {
    while (node && node.tag && !compoundMatches(node, comps[i])) node = node.parent;
    if (!node || !node.tag) return false;
    node = node.parent;
    i--;
  }
  return true;
}

function selectAll(root, selector) {
  var groups = splitTop(selector, ",").map(function(g) { return splitTop(g, " ").map(parseCompound); });
  var out = [];
  (function walk(n) {
    for (var i = 0; i < n.children.length; i++) {
      var ch = n.children[i];
      if (!ch.tag) continue;
      for (var g = 0; g < groups.length; g++) {
        if (groupMatches(ch, groups[g])) { out.push(ch); break; }
      }
      walk(ch);
    }
  })(root);
  return out;
}
function selectFirst(root, selector) { var r = selectAll(root, selector); return r.length ? r[0] : null; }

function absUrl(base, href) {
  href = String(href || "").trim();
  if (!href) return "";
  if (/^https?:\/\//i.test(href)) return href;
  var m = /^(https?:\/\/[^\/?#]+)([^?#]*)/i.exec(base || "");
  if (!m) return href;
  if (href.indexOf("//") === 0) return base.split(":")[0] + ":" + href;
  if (href[0] === "/") return m[1] + href;
  var dir = m[2].replace(/[^\/]*$/, "");
  return m[1] + (dir || "/") + href;
}

// =========================================================================
// HTTP helpers
// =========================================================================
function hostOf(u) { var m = /^(https?:\/\/[^\/?#]+)/i.exec(u || ""); return m ? m[1] : ""; }
function fixUrl(u) {
  u = String(u || "").trim();
  if (!u) return "";
  if (/^https?:\/\//i.test(u)) return u;
  return absUrl(MAIN_URL + "/", u);
}
function cookiesOf(res) {
  var raw = [];
  try { if (res.headers && typeof res.headers.getSetCookie === "function") raw = res.headers.getSetCookie(); } catch (e) {}
  if (!raw || !raw.length) {
    var s = "";
    try { s = res.headers.get("set-cookie") || ""; } catch (e) {}
    raw = s ? s.split(/,(?=\s*[A-Za-z0-9_\-]+=)/) : [];
  }
  return raw.map(function(c) { return String(c).split(";")[0].trim(); }).filter(function(c) { return c.indexOf("=") > 0; }).join("; ");
}
async function getText(url, headers, opts) {
  var res = await fetch(url, Object.assign({ headers: Object.assign({
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9"
  }, headers || {}) }, opts || {}));
  var body = await res.text();
  if (res.status >= 400) log("HTTP " + res.status + " for " + url);
  else if (/just a moment|cf-browser-verification|attention required/i.test(body.slice(0, 3000))) log("BLOCKED by Cloudflare check: " + url);
  return { status: res.status, body: body, url: res.url || url, cookies: cookiesOf(res) };
}
async function getDoc(url, headers) {
  var r = await getText(url, headers);
  return { doc: parseHtml(r.body), html: r.body, url: r.url, cookies: r.cookies, status: r.status };
}
function formBody(obj) {
  return Object.keys(obj).map(function(k) { return encodeURIComponent(k) + "=" + encodeURIComponent(obj[k]); }).join("&");
}
function qualityOf(s) {
  var m = /(\d{3,4})\s*[pP]/.exec(s || "");
  if (m) return m[1] + "p";
  if (/4k|2160/i.test(s || "")) return "2160p";
  return "Auto";
}
function pushLink(out, name, title, url, referer, quality, subs) {
  if (!url || !/^https?:\/\//i.test(url)) return;
  for (var i = 0; i < out.length; i++) if (out[i].url === url) return;
  out.push({
    name: name, title: title, url: url, quality: quality || "Auto",
    headers: { "User-Agent": UA, "Referer": referer || (hostOf(url) + "/") },
    subtitles: subs || []
  });
}

// =========================================================================
// Dean Edwards p.a.c.k.e.r unpacker (CloudStream getAndUnpack)
// =========================================================================
function unpackAll(html) {
  var out = [];
  var re = /\}\('((?:[^'\\]|\\[\s\S])*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\[\s\S])*)'\.split\('\|'\)/g, m;
  while ((m = re.exec(html)) !== null) {
    var p = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    var a = parseInt(m[2], 10), c = parseInt(m[3], 10), k = m[4].split("|");
    var enc = function(n) {
      return (n < a ? "" : enc(Math.floor(n / a))) + ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
    };
    while (c--) {
      if (k[c]) p = p.replace(new RegExp("\\b" + enc(c) + "\\b", "g"), k[c]);
    }
    out.push(p);
  }
  return out.join("\n");
}

// =========================================================================
// Extractors
// =========================================================================

// ---- PasteURL / PasteTot ----
async function pasteExtractor(url, referer, out, depth) {
  var pageUrl = /^https?:/i.test(url) ? url : "https://" + url;
  var first;
  try { first = await getDoc(pageUrl, {}); } catch (e) { log("paste fetch failed: " + e.message); return; }
  log("paste page " + pageUrl + " HTTP " + first.status + ", " + first.html.length + " bytes");
  var form = {};
  selectAll(first.doc, "form input[name]").forEach(function(i) { form[attr(i, "name")] = attr(i, "value"); });
  var doc = first.doc;
  if (Object.keys(form).length) {
    try {
      var ph = { "Referer": pageUrl, "Content-Type": "application/x-www-form-urlencoded" };
      if (first.cookies) ph["Cookie"] = first.cookies;
      var r = await getText(pageUrl, ph, { method: "POST", body: formBody(form) });
      log("paste unlock POST HTTP " + r.status + " (form fields: " + Object.keys(form).join(",") + ")");
      doc = parseHtml(r.body);
    } catch (e) { log("paste unlock failed: " + e.message); }
  }
  var links = [];
  selectAll(doc, "a[href]").forEach(function(a) {
    var h = attr(a, "href").trim();
    if (/^https?:/i.test(h) && h.indexOf("pasteurl") < 0 && h.indexOf("pastetot") < 0 && links.indexOf(h) < 0) links.push(h);
  });
  log("paste: " + links.length + " links");
  await Promise.all(links.map(function(l) {
    return resolveLink(l, pageUrl, out, depth + 1).catch(function(e) { log("paste link failed: " + e.message); });
  }));
}

// ---- StreamHG / Vibuxer ----
async function streamHG(url, referer, out) {
  var pageUrl = /^https?:/i.test(url) ? url : "https://hgcloud.to" + url;
  var fetchUrl = pageUrl.replace(/hgcloud\.to|streamhg\.com|streamhg\.to/, "vibuxer.com");
  var r;
  try { r = await getText(fetchUrl, { "Referer": referer || "https://hgcloud.to" }); }
  catch (e) { log("streamhg fetch failed: " + e.message); return; }
  var html = r.body;
  var unpacked = unpackAll(html);
  var text = (unpacked || html).replace(/\\\//g, "/");

  var subs = [];
  var sm, subRe = /https?:\/\/[^\s"'<>]+\.vtt[^\s"'<>]*/g;
  while ((sm = subRe.exec(text)) !== null) {
    var su = sm[0].trim();
    if (subs.some(function(s) { return s.url === su; })) continue;
    subs.push({ url: su, language: /_eng/i.test(su) ? "English" : "Subtitle", default: false });
  }

  var urls = [], um, urlRe = /https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4)[^\s"'<>]*/g;
  while ((um = urlRe.exec(text)) !== null) { var u = um[0].trim(); if (urls.indexOf(u) < 0) urls.push(u); }
  if (!urls.length) {
    var fm, fbRe = /https?:\/\/[^\s"'<>]*(?:master|index|playlist|hls)[^\s"'<>]*/g;
    while ((fm = fbRe.exec(text)) !== null) {
      var f = fm[0].trim();
      if ((f.indexOf(".m3u8") >= 0 || f.indexOf(".mp4") >= 0 || f.indexOf("/master") >= 0) && urls.indexOf(f) < 0) urls.push(f);
    }
  }
  log("streamhg: " + urls.length + " stream urls, " + subs.length + " subs");
  urls.forEach(function(s) { pushLink(out, "StreamHG", "StreamHG", s, fetchUrl, qualityOf(s), subs); });
}

// ---- Pixeldrain ----
function pixeldrain(url, referer, out) {
  var id = (/\/(?:u|file)\/([A-Za-z0-9]+)/.exec(url) || [])[1];
  if (!id) return;
  var host = /pixeldra\.in/i.test(url) ? "https://pixeldra.in" : "https://pixeldrain.com";
  pushLink(out, "Pixeldrain", "Pixeldrain", host + "/api/file/" + id + "?download", url, "Auto");
}

// ---- GDFlix ----
async function gdflix(url, referer, out, depth) {
  var pageUrl = /^https?:/i.test(url) ? url : "https://gdflix.io" + url;
  var domain = hostOf(pageUrl) || "https://gdflix.io";
  var doc;
  try { doc = (await getDoc(pageUrl, { "Referer": referer || "https://gdflix.io" })).doc; }
  catch (e) { log("gdflix fetch failed: " + e.message); return; }
  var anchors = selectAll(doc, "div.text-center a[href]");
  log("gdflix: " + anchors.length + " links");
  await Promise.all(anchors.map(async function(a) {
    var text = (a.children ? a : a) && textOf(a).replace(/\s+/g, " ").trim();
    var href = attr(a, "href").trim();
    if (!href) return;
    var isPixel = /pixeldrain\.com|pixeldra\.in/i.test(href) || /pixel/i.test(text);
    var isR2 = /Cloud R2|R2 Cloud/i.test(text) || (/cloud/i.test(text) && /r2/i.test(text));
    var target = /^https?:/i.test(href) ? href : domain + href;
    try {
      if (isPixel) {
        if (/pixeldrain\.com|pixeldra\.in/i.test(target)) { pixeldrain(target, pageUrl, out); return; }
        var r = await getText(target, { "Referer": pageUrl });
        var d2 = parseHtml(r.body), pl = null;
        selectAll(d2, "a[href]").forEach(function(x) {
          var h = attr(x, "href");
          if (!pl && /pixeldrain\.com|pixeldra\.in/i.test(h)) pl = h;
        });
        pixeldrain(pl || r.url, pageUrl, out);
      } else if (isR2) {
        var r2 = await getText(target, { "Referer": pageUrl });
        var d3 = parseHtml(r2.body);
        var el = selectFirst(d3, "a.btn-success, a.btn-primary, a[href*='download'], a.btn");
        var direct = (el && attr(el, "href").trim()) || r2.url;
        if (direct && /^https?:/i.test(direct)) {
          if (/pixeldrain\.com|pixeldra\.in/i.test(direct)) pixeldrain(direct, pageUrl, out);
          else pushLink(out, "GDFlix [Cloud R2]", "GDFlix [Cloud R2]", direct, pageUrl, "Auto");
        }
      }
    } catch (e) { log("gdflix link failed (" + text + "): " + e.message); }
  }));
}

// ---- Router (CloudStream loadExtractor for the hosts above) ----
async function resolveLink(url, referer, out, depth) {
  depth = depth || 0;
  if (!url || depth > 3) return;
  if (/pasteurl\.net|pastetot\.com/i.test(url)) return pasteExtractor(url, referer, out, depth);
  if (/hgcloud\.to|streamhg\.(com|to)|vibuxer\.com/i.test(url)) return streamHG(url, referer, out);
  if (/gdflix\.(io|dev|cfd)/i.test(url)) return gdflix(url, referer, out, depth);
  if (/pixeldrain\.com|pixeldra\.in/i.test(url)) return pixeldrain(url, referer, out);
  log("no extractor for " + url);
}

// =========================================================================
// Site: search + page
// =========================================================================
var SITE_STOP = { the: 1, a: 1, an: 1, and: 1, full: 1, movie: 1, film: 1, watch: 1, online: 1, free: 1, download: 1,
                  hd: 1, bengali: 1, bangla: 1, hindi: 1, dubbed: 1, dual: 1, audio: 1, web: 1, series: 1, sub: 1, subtitle: 1,
                  mtv: 1, netflix: 1 };
var TAG_RE = /^(hindi|english|bengali|bangla|tamil|telugu|dubbed|dual audio|\d{4}|season\s*\d+|s\d+|part\s*\d+)\b/i;

function cleanTitle(t) {
  t = String(t || "");
  var prev;
  do {
    prev = t;
    t = t.replace(/\s*[\(\[]([^\)\]]*)[\)\]]\s*$/, function(m, inner) { return TAG_RE.test(inner.trim()) ? "" : m; });
  } while (t !== prev);
  return t;
}
function tokens(s) {
  s = String(s || "").toLowerCase();
  if (s.normalize) s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  s = s.replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  return s ? s.split(" ").filter(function(w) { return !SITE_STOP[w]; }) : [];
}
function titleScore(cand, wants) {
  var a = tokens(cleanTitle(cand));
  if (!a.length) return 0;
  var best = 0;
  for (var i = 0; i < wants.length; i++) {
    var b = tokens(wants[i]);
    if (!b.length) continue;
    if (a.join(" ") === b.join(" ")) return 100;
    var inB = {}, seen = {}, inter = 0;
    b.forEach(function(x) { inB[x] = 1; });
    a.forEach(function(x) { if (inB[x] && !seen[x]) { inter++; seen[x] = 1; } });
    var s = Math.round(100 * inter / (a.length + b.length - inter));
    if (s > best) best = s;
  }
  return best;
}

async function searchSite(query) {
  var url = MAIN_URL + "/search?q=" + encodeURIComponent(query);
  var r = await getDoc(url, { "Referer": MAIN_URL + "/" });
  log("search page HTTP " + r.status + ", " + r.html.length + " bytes");
  var map = {}, order = [];
  selectAll(r.doc, ".latest-movie-img-container, .movie-img, div.movie, article, div.latest-movie, div[class*='col']").forEach(function(el) {
    var anchors = selectAll(el, "a[href*='/watch/']");
    var urls = [];
    anchors.forEach(function(a) { var u = fixUrl(attr(a, "href")); if (u && urls.indexOf(u) < 0) urls.push(u); });
    if (urls.length !== 1) return;            // skip containers that hold several results
    var a0 = anchors[0];
    var tEl = selectFirst(el, ".movie-title, h3, h2, h1");
    var title = (tEl && text(tEl)) || attr(a0, "title").trim() || text(a0) || (function() { var im = selectFirst(el, "img"); return im ? attr(im, "alt").trim() : ""; })();
    if (!title || map[urls[0]]) return;
    map[urls[0]] = { title: title, url: urls[0] };
    order.push(urls[0]);
  });
  if (!order.length) {
    var anyWatch = selectAll(r.doc, "a[href*='/watch/']").length;
    log("search: 0 results (links to /watch/ on page: " + anyWatch + "). Page starts: " + text(r.doc).slice(0, 160));
  }
  return order.map(function(u) { return map[u]; });
}

function parsePage(doc, html, pageUrl) {
  var h1 = selectFirst(doc, "h1, h2.title, .movie-details h1, .single-title");
  var title = h1 ? text(h1) : "";
  var year = 0;
  selectAll(doc, "a[href*='/year/']").forEach(function(a) {
    var n = parseInt(text(a), 10);
    if (!year && n) year = n;
  });
  if (!year) { var ye = selectFirst(doc, ".label-year, .year"); if (ye) year = parseInt(text(ye), 10) || 0; }

  var section = selectFirst(doc, "#download, .download, div[id*='download']") || doc;
  var links = [], seen = {};
  selectAll(section, "a[href]").forEach(function(a) {
    var href = fixUrl(attr(a, "href"));
    if (!href || seen[href]) return;
    if (href.indexOf("pasteurl") >= 0 || href.indexOf("pastetot") >= 0 || href.indexOf("/view/") >= 0) {
      seen[href] = 1;
      links.push({ url: href, text: text(a) });
    }
  });

  // episodes: same name/season/episode rules as the Kotlin load()
  var episodes = [];
  var looksSeries = links.length > 1 && (/series|season/i.test(pageUrl) || /Season/i.test(html));
  if (looksSeries) {
    links.forEach(function(l, idx) {
      var name = l.text || ("Episode " + (idx + 1));
      var seasonNum = 1, epNum = idx + 1;
      var sm = /S(?:eason)?\s*(\d+)/i.exec(name);
      if (sm) { seasonNum = parseInt(sm[1], 10) || 1; epNum = 1; }
      var em = /E(?:pisode)?\s*(\d+)/i.exec(name);
      if (em) epNum = parseInt(em[1], 10) || (idx + 1);
      episodes.push({ url: l.url, name: name, season: seasonNum, episode: epNum });
    });
  }
  // a page is a series only when at least two links really carry season/episode markers
  var marked = links.filter(function(l) { return /S(?:eason)?\s*\d+|E(?:pisode)?\s*\d+/i.test(l.text); }).length;
  var isSeries = episodes.length > 0 && (marked >= 2 || /series/i.test(pageUrl));
  return { title: title, year: year, links: links, episodes: isSeries ? episodes : [], isSeries: isSeries };
}

// =========================================================================
// TMDB + main
// =========================================================================
async function getTmdbInfo(tmdbId, mediaType) {
  var ep = mediaType === "movie" ? "movie" : "tv";
  var res = await fetch(TMDB_BASE + "/" + ep + "/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&append_to_response=alternative_titles");
  if (!res.ok) throw new Error("TMDB HTTP " + res.status);
  var d = await res.json();
  var title = d.title || d.name;
  var date = d.release_date || d.first_air_date || "";
  var list = [title, d.original_title || d.original_name];
  var alt = d.alternative_titles ? (d.alternative_titles.titles || d.alternative_titles.results || []) : [];
  alt.forEach(function(a) {
    if (a && a.title && /^(IN|US|GB|BD)$/.test(a.iso_3166_1 || "") && list.length < 10) list.push(a.title);
  });
  var titles = [];
  list.forEach(function(t) { if (t && titles.indexOf(t) < 0) titles.push(t); });
  return { title: title, year: date.substring(0, 4), titles: titles };
}

async function pickPage(info, isMovie, season, episode) {
  var queries = [];
  info.titles.slice(0, 3).forEach(function(t) { if (t && queries.indexOf(t) < 0 && tokens(t).length) queries.push(t); });
  for (var qi = 0; qi < queries.length; qi++) {
    var results = [];
    try { results = await searchSite(queries[qi]); } catch (e) { log("search failed: " + e.message); }
    log("search \"" + queries[qi] + "\" -> " + results.length + " results");
    results.slice(0, 6).forEach(function(r) { log("  result \"" + r.title + "\" title-score=" + titleScore(r.title, info.titles)); });
    var pre = results.map(function(r) { return { r: r, ts: titleScore(r.title, info.titles) }; })
                     .filter(function(x) { return x.ts >= 45; })
                     .sort(function(a, b) { return b.ts - a.ts; }).slice(0, 4);
    var scored = await Promise.all(pre.map(async function(x) {
      try {
        var pg = await getDoc(x.r.url, { "Referer": MAIN_URL + "/" });
        var p = parsePage(pg.doc, pg.html, x.r.url);
        log("  page \"" + x.r.title + "\": year=" + (p.year || "-") + ", paste links=" + p.links.length + ", episodes=" + p.episodes.length);
        if (p.isSeries === isMovie) { log("  skip \"" + x.r.title + "\" (wrong type: " + (p.isSeries ? "series" : "movie") + ")"); return null; }
        var ts = Math.max(x.ts, titleScore(p.title, info.titles));
        var yr = parseInt(info.year, 10), score = ts;
        if (p.year && yr) {
          if (isMovie) score += p.year === yr ? 40 : (Math.abs(p.year - yr) === 1 ? 15 : -30);
          else if (p.year === yr) score += 10;
        }
        var yearHit = !!p.year && p.year === yr;
        var ok = ts >= 70 || (ts >= 45 && yearHit);
        var target = null;
        if (!isMovie) {
          target = p.episodes.filter(function(e) { return e.season === season && e.episode === episode; })[0] || null;
          if (!target) {
            log("  skip \"" + x.r.title + "\" (no S" + season + "E" + episode + "; has " + p.episodes.length + " episodes)");
            return null;
          }
          score += 25;
        }
        log("  candidate \"" + x.r.title + "\" title=" + ts + " year=" + (p.year || "-") + " score=" + score + (ok ? "" : " (rejected)"));
        return ok ? { page: p, target: target, score: score, url: x.r.url } : null;
      } catch (e) { log("  page failed: " + e.message); return null; }
    }));
    var good = scored.filter(Boolean).sort(function(a, b) { return b.score - a.score; });
    if (good.length) return good[0];
  }
  return null;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  var info = await getTmdbInfo(tmdbId, mediaType);
  var isMovie = mediaType === "movie";
  season = parseInt(season, 10) || 1;
  episode = parseInt(episode, 10) || 1;
  log("TMDB: \"" + info.title + "\" (" + info.year + ") " + (isMovie ? "Movie" : "S" + season + "E" + episode));

  var pick = await pickPage(info, isMovie, season, episode);
  if (!pick) throw new Error("No match on BanglaPlex for \"" + info.title + "\"");
  log("Selected: " + pick.url);

  var links = isMovie ? pick.page.links.map(function(l) { return l.url; }) : [pick.target.url];
  var out = [];
  await Promise.all(links.map(function(l) {
    return resolveLink(l, MAIN_URL + "/", out, 0).catch(function(e) { log("link failed: " + e.message); });
  }));
  if (!out.length) throw new Error("No playable links extracted");

  var rank = function(q) { return parseInt(q, 10) || 0; };
  out.sort(function(a, b) { return rank(b.quality) - rank(a.quality); });
  return out.map(function(s) { s.name = "BanglaPlex " + s.name; return s; });
}

module.exports = { getStreams };
