// iccftp.js - ICC FTP Server for Nuvio (ported from the CloudStream Kotlin provider)
// NOTE: the server address is a private LAN address, so this only works on that network.
"use strict";

// ====== EDIT IF NEEDED ======
var MAIN_URL = "http://10.16.100.244";
var TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
// =============================

var TMDB_BASE = "https://api.themoviedb.org/3";
var UA_MOBILE = "Mozilla/5.0 (Linux; Android 12; SM-M025F Build/SP1A.210812.016) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
var UA_SESSION = "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36";

function log(m) { console.log("[ICCFTP] " + m); }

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
// HTTP + session
// =========================================================================
function siteHeaders(cookie) {
  var h = {
    "User-Agent": UA_MOBILE,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-GB,en-US;q=0.9,en;q=0.8",
    "Referer": MAIN_URL + "/",
    "X-Requested-With": "com.mycompany.app.soulbrowser"
  };
  if (cookie) h["Cookie"] = cookie;
  return h;
}
function cookiesOf(res) {
  var raw = [];
  try { if (res.headers && typeof res.headers.getSetCookie === "function") raw = res.headers.getSetCookie(); } catch (e) {}
  if (!raw || !raw.length) {
    var s = "";
    try { s = res.headers.get("set-cookie") || ""; } catch (e) {}
    raw = s ? s.split(/,(?=\s*[A-Za-z0-9_\-]+=)/) : [];
  }
  return raw.map(function(c) { return String(c).split(";")[0].trim(); }).filter(function(c) { return c.indexOf("=") > 0; });
}
async function httpGet(url, headers) {
  var res = await fetch(url, { headers: headers });
  var body = await res.text();
  if (res.status >= 400) log("HTTP " + res.status + " for " + url);
  return { status: res.status, body: body, cookies: cookiesOf(res) };
}
async function httpPost(url, headers, form) {
  var body = Object.keys(form).map(function(k) { return encodeURIComponent(k) + "=" + encodeURIComponent(form[k]); }).join("&");
  var res = await fetch(url, { method: "POST", headers: headers, body: body });
  return { status: res.status, body: await res.text() };
}

var SESSION = null;   // { id, cookie, token }
async function getSession() {
  if (SESSION && SESSION.id) return SESSION;
  var r = await httpGet(MAIN_URL, { "User-Agent": UA_SESSION, "Referer": "http://10.16.100.202/" });
  var m = /session=([a-f0-9]{20,})/.exec(r.body);
  var phpsess = "";
  r.cookies.forEach(function(c) { if (c.indexOf("PHPSESSID=") === 0) phpsess = c; });
  var id = m ? m[1] : (phpsess ? phpsess.slice(10) : "");
  SESSION = { id: id, cookie: phpsess, token: "" };
  log("session: " + (id ? id.slice(0, 8) + "..." : "(none)") + " (HTTP " + r.status + ")");
  return SESSION;
}
async function getToken(sess) {
  if (sess.token) return sess.token;
  var r = await httpGet(MAIN_URL + "/dashboard.php?session=" + sess.id + "&category=0", siteHeaders(sess.cookie));
  var m = /name="token"\s+value="([^"]+)"/.exec(r.body);
  sess.token = m ? m[1] : "";
  log("token: " + (sess.token ? "ok" : "NOT FOUND"));
  return sess.token;
}

// =========================================================================
// Page helpers (same selectors as the Kotlin)
// =========================================================================
function closestWithClass(el, cls) {
  var n = el;
  while (n && n.tag) {
    if ((attr(n, "class") || "").split(/\s+/).indexOf(cls) >= 0) return n;
    n = n.parent;
  }
  return null;
}
function fixImage(p) {
  p = String(p || "").trim();
  if (!p) return "";
  return /^https?:/i.test(p) ? p : MAIN_URL + "/" + p.replace(/^\/+/, "");
}
function playerUrl(sess, id) { return MAIN_URL + "/player.php?session=" + sess.id + "&play=" + id; }
function idOfHref(href) { return substringBefore(substringAfter(href || "", "play="), "&"); }
function substringAfter(s, d) { var i = s.indexOf(d); return i < 0 ? s : s.slice(i + d.length); }
function substringBefore(s, d) { var i = s.indexOf(d); return i < 0 ? s : s.slice(0, i); }

// the list of posts on a page: [{ id, title }]
function postsOf(doc, skipId) {
  var out = [], seen = {};
  selectAll(doc, ".post a.image[href*='play='], .post-wrapper a[href*='play=']").forEach(function(a) {
    var id = idOfHref(attr(a, "href"));
    if (!id || id === skipId || seen[id]) return;
    var post = closestWithClass(a, "post");
    var tEl = post ? selectFirst(post, ".title") : null;
    var img = selectFirst(a, "img");
    var title = (tEl && text(tEl)) || (img && attr(img, "alt").trim()) || "";
    if (!title) return;
    seen[id] = 1;
    out.push({ id: id, title: title });
  });
  return out;
}

async function searchSite(sess, query) {
  var token = await getToken(sess);
  var url = MAIN_URL + "/dashboard.php?session=" + sess.id;
  var h = siteHeaders(sess.cookie);
  h["Content-Type"] = "application/x-www-form-urlencoded";
  h["Origin"] = MAIN_URL;
  h["Referer"] = url;
  var r = await httpPost(url, h, { token: token, psearch: query });
  var list = postsOf(parseHtml(r.body), "");
  log("search \"" + query + "\" -> " + list.length + " results (HTTP " + r.status + ")");
  return list;
}

// the player page: title, table fields, video links
async function loadPlayer(sess, id) {
  var r = await httpGet(playerUrl(sess, id), siteHeaders(sess.cookie));
  var doc = parseHtml(r.body);
  var modal = selectFirst(doc, ".modal-dialog") || doc;
  var tEl = selectFirst(modal, ".modal-title");
  var title = tEl ? text(tEl) : "";
  if (!title) { var dt = selectFirst(doc, "title"); title = dt ? text(dt).replace(/ICC FTP SERVER/i, "").trim() : ""; }
  var info = { title: title, year: 0, category: "", genre: "", description: "", doc: doc, id: id };
  selectAll(modal, "table.ewTable tr").forEach(function(row) {
    var cells = elementChildren(row).filter(function(c) { return c.tag === "td"; });
    if (cells.length < 2) return;
    var label = text(cells[0]).replace(/:/g, "").trim();
    var value = text(cells[1]);
    if (label === "Generic Name") info.genre = value;
    else if (label === "Category") info.category = value;
    else if (label === "Year") info.year = parseInt(value, 10) || 0;
    else if (label === "Discription" || label === "Description") info.description = value;
  });
  var urls = [];
  var addUrl = function(h) {
    h = String(h || "").trim();
    if (!h) return;
    var full = /^https?:/i.test(h) ? h : MAIN_URL + "/" + h.replace(/^\/+/, "");
    if (/\s/.test(full)) full = encodeURI(full);
    if (urls.indexOf(full) < 0) urls.push(full);
  };
  selectAll(modal, "a[href]").forEach(function(a) {
    var h = attr(a, "href");
    if (/\.(mp4|mkv|avi)/i.test(h)) addUrl(h);
  });
  if (!urls.length) {
    selectAll(doc, "video source, video").forEach(function(el) { addUrl(attr(el, "src") || attr(el, "data-src")); });
  }
  info.videoUrls = urls;
  info.isSeries = /Season/i.test(title) || /Episode/i.test(title) || /Serials/i.test(info.category);
  return info;
}

// season / episode as written in a title
function parseSE(title) {
  var s = /Season\s*(\d+)/i.exec(title) || /\bS(\d+)\s*E\d+/i.exec(title);
  var e = /Episode\s*(\d+)/i.exec(title) || /\bS\d+\s*E(\d+)/i.exec(title) || /\bE(\d+)\b/i.exec(title);
  return { season: s ? parseInt(s[1], 10) : null, episode: e ? parseInt(e[1], 10) : null };
}

// =========================================================================
// Title matching (site titles look like "Titanic (1997) 1080p BluRay")
// =========================================================================
function norm(s) {
  s = String(s || "").toLowerCase();
  if (s.normalize) s = s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return s.replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
function toks(s) { return norm(s).split(" ").filter(function(w) { return w && w !== "the" && w !== "and" && w !== "a"; }); }
var NEXT_OK = /^(19\d\d|20\d\d|season|s\d+|s\d+e\d+|e\d+|episode|complete|web|webdl|webrip|hdrip|hdtv|bluray|brrip|dvdrip|dual|hindi|english|bangla|bengali|uncut|extended|hd|4k|\d{3,4}p?|x264|x265|hevc|full|movie|series|all|ep\d*)$/;
function titleMatch(cand, wants) {
  var a = toks(cand), best = 0;
  wants.forEach(function(w) {
    var b = toks(w);
    if (!b.length || a.length < b.length) return;
    var starts = true;
    for (var i = 0; i < b.length; i++) if (a[i] !== b[i]) { starts = false; break; }
    var score = 0;
    if (starts) { var nx = a[b.length]; score = (!nx || NEXT_OK.test(nx)) ? 100 : 60; }
    else if ((" " + a.join(" ") + " ").indexOf(" " + b.join(" ") + " ") >= 0) score = 55;
    if (score > best) best = score;
  });
  return best;
}
function qualityOf(s) {
  var l = String(s || "").toLowerCase();
  var pats = [["2160p", "2160p"], ["4k", "2160p"], ["1080p", "1080p"], ["720p", "720p"], ["480p", "480p"], ["360p", "360p"]];
  for (var i = 0; i < pats.length; i++) if (l.indexOf(pats[i][0]) >= 0) return pats[i][1];
  return "Auto";
}

// =========================================================================
// TMDB + streams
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
  alt.forEach(function(a) { if (a && a.title && /^(US|GB|IN|BD)$/.test(a.iso_3166_1 || "") && list.length < 8) list.push(a.title); });
  var titles = [];
  list.forEach(function(t) { if (t && titles.indexOf(t) < 0) titles.push(t); });
  return { title: title, year: parseInt(date.substring(0, 4), 10) || 0, titles: titles };
}

function toStreams(info, urls) {
  var out = [];
  urls.forEach(function(u) {
    var q = qualityOf(u);
    var file = decodeURIComponent(u.split("?")[0].split("/").pop() || "");
    out.push({
      name: "ICC FTP",
      title: (q !== "Auto" ? q + " - " : "") + file,
      url: u,
      quality: q,
      headers: { "Referer": MAIN_URL + "/", "User-Agent": UA_MOBILE, "Range": "bytes=0-" },
      subtitles: []
    });
  });
  var rank = function(x) { return parseInt(x.quality, 10) || 0; };
  out.sort(function(a, b) { return rank(b) - rank(a); });
  return out;
}

async function findMovie(sess, info) {
  var queries = [info.title];
  if (info.year) queries.push(info.title + " " + info.year);
  var seen = {}, cands = [];
  for (var qi = 0; qi < queries.length; qi++) {
    var list = await searchSite(sess, queries[qi]).catch(function() { return []; });
    list.forEach(function(r) {
      if (seen[r.id]) return;
      seen[r.id] = 1;
      var tm = titleMatch(r.title, info.titles);
      if (tm >= 55) cands.push({ r: r, tm: tm });
    });
    if (cands.some(function(c) { return c.tm >= 100; })) break;
  }
  cands.sort(function(a, b) { return b.tm - a.tm; });
  var pages = await Promise.all(cands.slice(0, 4).map(async function(c) {
    try {
      var p = await loadPlayer(sess, c.r.id);
      if (p.isSeries) { log("  skip \"" + c.r.title + "\" (series)"); return null; }
      if (!p.videoUrls.length) { log("  skip \"" + c.r.title + "\" (no video links)"); return null; }
      var score = c.tm;
      var years = (c.r.title.match(/\b(19\d\d|20\d\d)\b/g) || []).map(Number);
      var yr = p.year || years[0] || 0;
      if (info.year && yr) score += yr === info.year ? 40 : (Math.abs(yr - info.year) === 1 ? 15 : -30);
      log("  candidate \"" + c.r.title + "\" title=" + c.tm + " year=" + (yr || "-") + " score=" + score);
      return { p: p, score: score, tm: c.tm, yearOk: !!yr && Math.abs(yr - info.year) <= 1 };
    } catch (e) { log("  page failed: " + e.message); return null; }
  }));
  var good = pages.filter(Boolean).sort(function(a, b) { return b.score - a.score; });
  var best = good[0];
  if (best && best.tm < 90 && !best.yearOk) return null;   // sequel-style match without a matching year
  return best ? best.p : null;
}

async function findEpisode(sess, info, season, episode) {
  var queries = [info.title, info.title + " Season " + season];
  var seen = {}, results = [];
  for (var qi = 0; qi < queries.length; qi++) {
    var list = await searchSite(sess, queries[qi]).catch(function() { return []; });
    list.forEach(function(r) { if (!seen[r.id]) { seen[r.id] = 1; results.push(r); } });
  }
  // 1) a result that is already the wanted episode (title carries season/episode)
  var direct = null, pages = [];
  results.forEach(function(r) {
    var tm = titleMatch(r.title, info.titles);
    if (tm < 90) return;
    var se = parseSE(r.title);
    var sOk = se.season === season || (se.season === null && season === 1);
    if (se.episode === episode && sOk && !direct) direct = r;
    else if (se.episode === null && (se.season === null || se.season === season)) pages.push(r);
  });
  if (direct) {
    log("episode found directly: \"" + direct.title + "\"");
    return await loadPlayer(sess, direct.id);
  }
  // 2) open the season / show pages and look through their episode lists
  for (var i = 0; i < Math.min(3, pages.length); i++) {
    var page;
    try { page = await loadPlayer(sess, pages[i].id); } catch (e) { continue; }
    if (!page.isSeries && !postsOf(page.doc, page.id).length) continue;
    var pageSeason = parseSE(page.title).season;
    var eps = postsOf(page.doc, page.id).map(function(p, idx) {
      var se = parseSE(p.title);
      return { id: p.id, title: p.title, season: se.season || pageSeason || 1, episode: se.episode || (idx + 1) };
    });
    log("page \"" + pages[i].title + "\": " + eps.length + " episodes listed");
    var hit = eps.filter(function(e) { return e.season === season && e.episode === episode; })[0];
    if (hit) return await loadPlayer(sess, hit.id);
    // the page itself may be the (single) wanted episode
    var own = parseSE(page.title);
    if (page.videoUrls.length && own.episode === episode && (own.season || 1) === season) return page;
  }
  return null;
}

async function getStreams(tmdbId, mediaType, season, episode) {
  var info = await getTmdbInfo(tmdbId, mediaType);
  var isMovie = mediaType === "movie";
  season = parseInt(season, 10) || 1;
  episode = parseInt(episode, 10) || 1;
  log("TMDB: \"" + info.title + "\" (" + info.year + ") " + (isMovie ? "Movie" : "S" + season + "E" + episode));

  var sess = await getSession();
  if (!sess.id) throw new Error("No session id from " + MAIN_URL + " (is the server reachable?)");

  var page = isMovie ? await findMovie(sess, info) : await findEpisode(sess, info, season, episode);
  if (!page) throw new Error("No match on ICC FTP for \"" + info.title + "\"");
  log("Selected: \"" + page.title + "\" with " + page.videoUrls.length + " video link(s)");
  if (!page.videoUrls.length) throw new Error("No video links on the page");
  return toStreams(info, page.videoUrls);
}

module.exports = { getStreams };
