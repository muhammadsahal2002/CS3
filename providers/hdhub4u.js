// hdhub4u.js - HDHub4U for Nuvio (ported from the CloudStream smali)
// Ported: search, page link collection (movie + series), Hubdrive, Hblinks, HUBCDN, HubCloud.
// Added from the extra smali files: getRedirectLinks / cleanTitle / pen (UtilsKt), PixelDrain + PixelDrainDev,
// VidStack (with a pure-JS AES), the search + Cinemeta data models (Search, RequestParams, TextMatchInfo,
// ResponseDataLocal, VideoLocal). Parts marked [NEW] below.
// NOT in the uploaded files (so reconstructed or skipped): see notes marked [RECONSTRUCTED] / [SKIPPED].
"use strict";

// ====== EDIT IF NEEDED ======
var MAIN_URL = "https://new17.hdhub4u.cl";   // Fallback domain. The script auto-updates this via API!
var DOMAINS_URL = "";                        // Not needed since we use fetchLiveDomain()
var TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
// =============================

var TMDB_BASE = "https://api.themoviedb.org/3";
var SEARCH_API = "https://search.pingora.fyi/collections/post/documents/search?q="; 
var UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36";
var SITE_HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.7",
  "Cookie": "xla=s4t",
  "Sec-GPC": "1",
  "sec-ch-ua-platform": '"Android"',
  "sec-ch-ua-mobile": "?1",
  "sec-ch-ua": '"Not-A.Brand";v="99", "Brave";v="157", "Chromium";v="157"'
};
var HUBCLOUD_BASE = null;

function log(m) { console.log("[HDHub4U] " + m); }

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
async function getText(url, headers, extra) {
  var opts = Object.assign({ headers: headers || {} }, extra || {});
  var res = await fetch(url, opts);
  return { res: res, body: await res.text(), status: res.status };
}
async function getDoc(url, headers) {
  var r = await getText(url, headers);
  return parseHtml(r.body);
}
function hostOf(u) { var m = /^(https?:\/\/[^\/?#]+)/i.exec(u || ""); return m ? m[1] : ""; }
function b64decode(s) {
  try { return typeof atob === "function" ? atob(s) : Buffer.from(s, "base64").toString("binary"); }
  catch (e) { return null; }
}
function substringAfter(s, d) { var i = s.indexOf(d); return i < 0 ? s : s.slice(i + d.length); }
function substringAfterLast(s, d) { var i = s.lastIndexOf(d); return i < 0 ? s : s.slice(i + d.length); }
function substringBefore(s, d) { var i = s.indexOf(d); return i < 0 ? s : s.slice(0, i); }

async function fetchLiveDomain() {
  // The exact API endpoint from the site's script
  var apiEndpoint = "https://h4.suncdn.org/host/";
  
  // The API requires a "version" parameter based on the date/hour
  var now = new Date();
  var v = now.getFullYear() + "" + (now.getMonth() + 1) + "" + now.getDate() + now.getHours();

  try {
    var res = await fetch(apiEndpoint + "?v=" + v, { headers: SITE_HEADERS });
    if (res.ok) {
      var data = await res.json();
      if (data && data.c) {
        // data.c is base64 encoded (e.g., "aHR0cHM6Ly9uZXcxNy5oZGh1YjR1LmNsLz91dG09bW4x")
        var decoded = base64Decode(data.c);
        if (decoded && decoded.indexOf("http") === 0) {
          // Strip the "/?utm=mn1" part so we just get the base domain
          var baseDomain = decoded.split("?")[0].replace(/\/+$/, "");
          log("✅ API found live domain: " + baseDomain);
          return baseDomain;
        }
      }
    }
  } catch (e) {
    log("❌ API failed: " + e.message);
  }
  
  log("⚠️ Using fallback domain: " + MAIN_URL);
  return MAIN_URL;
}

async function loadDomains() {
  if (!DOMAINS_URL) return;
  try {
    var r = await fetch(DOMAINS_URL);
    if (!r.ok) return;
    var d = await r.json();
    var site = d.HDHUB4u || d.hdhub4u || d.HDHub4u;
    if (site) MAIN