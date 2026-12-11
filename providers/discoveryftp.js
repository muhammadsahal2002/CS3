// discoveryftp.js - (BDIX) Dflix Movies + Series for Nuvio
// Ported from the Kotlin CloudStream providers DflixMoviesProvider / DflixSeriesProvider
// (movies.discoveryftp.net). Both Kotlin providers treat the link they collect on the detail
// page as the FINAL playable file — loadLinks() just wraps it in an ExtractorLink with no further
// resolving step — so this does the same: one request to find the page, one to read the direct link.
//
// [UNVERIFIED] I have no captured HTML from this site, only the Kotlin source. The nth-child-based
// selectors in that source (e.g. "div.col-md-12:nth-child(3) > div:nth-child(1) > a:nth-child(1)")
// cannot be translated exactly without seeing real markup, so those spots use a close equivalent plus
// a couple of fallbacks, marked [GUESS] below. If search or the final link comes back wrong, send me
// a capture of the search results page, a movie page and a series/season page (like the GoToon/HDHub4U
// ones earlier) and I will correct the selectors against the real HTML.
"use strict";

var MAIN_URL = "https://movies.discoveryftp.net";
var TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
var TMDB_BASE = "https://api.themoviedb.org/3";
var UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36";

function log(m) { console.log("[DiscoveryFTP] " + m); }

// =========================================================================
// Mini HTML parser + selector engine (same one used in hdhub4u.js; no DOM library here)
// =========================================================================
var VOID = { area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1, meta: 1, param: 1, source: 1, track: 1, wbr: 1 };

function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, function(m, e) {
    if (e[0] === "#") {
      var n = (e[1] === "x" || e[1] === "X") ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return isNaN(n) ? m : String.fromCodePoint(n);
    }
    var map = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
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
function text(el) { return el ? decodeEntities(textOf(el)).replace(/\s+/g, " ").trim() : ""; }
function attr(el, name) { return (el && el.attrs && el.attrs[name]) || ""; }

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
  if (href.indexOf("//") === 0) return "https:" + href;
  var m = /^(https?:\/\/[^\/?#]+)([^?#]*)/i.exec(base || "");
  if (!m) return href;
  if (href[0] === "/") return m[1] + href;
  var dir = m[2].replace(/[^\/]*$/, "");
  return m[1] + (dir || "/") + href;
}

// =========================================================================
// HTTP
// =========================================================================
function siteHeaders(referer) {
  var h = {
    "User-Agent": UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-GB,en;q=0.9"
  };
  if (referer) h["Referer"] = referer;
  return h;
}

function getDoc(url, referer) {
  return fetch(url, { headers: siteHeaders(referer) }).then(function(r) {
    log("  GET " + url.replace(MAIN_URL, "") + " -> HTTP " + r.status);
    return r.ok ? r.text() : null;
  }).then(function(body) { return body ? parseHtml(body) : null; })
    .catch(function(e) { log("  request failed: " + e.message); return null; });
}

function postDoc(url, referer, formBody) {
  var headers = siteHeaders(referer);
  headers["Content-Type"] = "application/x-www-form-urlencoded";
  return fetch(url, { method: "POST", headers: headers, body: formBody }).then(function(r) {
    log("  POST " + url.replace(MAIN_URL, "") + " -> HTTP " + r.status);
    return r.ok ? r.text() : null;
  }).then(function(body) { return body ? parseHtml(body) : null; })
    .catch(function(e) { log("  request failed: " + e.message); return null; });
}

// [GUESS] fixImageUrl(), translated from the Kotlin version as-is (same odd "300//" cleanups)
function fixImageUrl(url) {
  if (!url) return null;
  var fixed = String(url).trim();
  if (fixed.indexOf("//") === 0) fixed = "https:" + fixed;
  else if (fixed.indexOf("http://") === 0) fixed = fixed.replace("http://", "https://");
  else if (fixed.indexOf("http") !== 0) fixed = MAIN_URL + "/" + fixed.replace(/^\/+/, "");
  return fixed.replace("300//", "300/").replace("1080//", "1080/").replace("media//", "media/");
}

// =========================================================================
// Title matching (the Kotlin providers pick the first search hit; here we score them,
// since TMDB can give a slightly different title than the one on-site)
// =========================================================================
function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function yearIn(str) {
  var m = /\b(19|20)\d{2}\b/.exec(str || "");
  return m ? m[0] : null;
}

function scoreTitle(candidate, wantTitle, wantYear) {
  var a = norm(candidate).split(" ").filter(Boolean);
  var b = norm(wantTitle).split(" ").filter(Boolean);
  if (!a.length || !b.length) return 0;
  var setA = {};
  a.forEach(function(w) { setA[w] = 1; });
  var hits = 0;
  b.forEach(function(w) { if (setA[w]) hits++; });
  var score = (hits / b.length) * 70;
  if (norm(candidate).indexOf(norm(wantTitle)) === 0) score += 20;
  var cy = yearIn(candidate);
  if (wantYear && cy) score += (cy === String(wantYear)) ? 25 : -15;
  return score;
}

function pickBest(items, wantTitle, wantYear) {
  var best = null, bestScore = -1;
  items.forEach(function(it) {
    var s = scoreTitle(it.title, wantTitle, wantYear);
    if (s > bestScore) { bestScore = s; best = it; }
  });
  if (best) log("  picked \"" + best.title + "\" (score " + bestScore.toFixed(1) + ") " + best.url);
  return best;
}

function qualityOf(str) {
  var m = /(480|720|1080|2160)\s*p|4k/i.exec(str || "");
  if (!m) return "Auto";
  return /4k/i.test(m[0]) ? "2160p" : m[1] + "p";
}

// =========================================================================
// TMDB
// =========================================================================
function getTmdbInfo(tmdbId, mediaType) {
  var ep = mediaType === "movie" ? "movie" : "tv";
  var url = TMDB_BASE + "/" + ep + "/" + tmdbId + "?api_key=" + TMDB_API_KEY;
  return fetch(url).then(function(r) { return r.ok ? r.json() : null; }).then(function(d) {
    if (!d) return null;
    var title = d.title || d.name;
    var date = d.release_date || d.first_air_date || "";
    return { title: title, year: date ? date.substring(0, 4) : "" };
  });
}

// =========================================================================
// Movies — search (GET /m/find/<query>) -> card list -> detail page -> direct link
// =========================================================================
function parseMovieCards(doc) {
  var cards = selectAll(doc, "div.card");
  var out = [];
  cards.forEach(function(card) {
    // Kotlin: div.card:not(:has(div.poster.disable)) — skip cards whose poster is marked disabled
    if (selectFirst(card, ".poster.disable")) return;

    var a = selectFirst(card, "a");
    var href = a ? attr(a, "href") : "";
    if (!href) return;

    var h3 = selectFirst(card, "h3");
    var feedback = selectFirst(card, ".feedback span");
    var title = (text(h3) + " " + text(feedback)).trim();
    if (!title) return;

    var badge = a ? selectFirst(a, "span") : null;
    var img = selectFirst(card, ".poster img") || selectFirst(card, "img");

    out.push({
      title: title,
      url: absUrl(MAIN_URL, href),
      poster: fixImageUrl(img ? attr(img, "src") : null),
      badge: text(badge)
    });
  });
  return out;
}

function searchMovies(query) {
  return getDoc(MAIN_URL + "/m/find/" + encodeURIComponent(query), MAIN_URL + "/m").then(function(doc) {
    if (!doc) return [];
    var items = parseMovieCards(doc);
    log("  search \"" + query + "\": " + items.length + " card(s)");
    return items;
  });
}

// [GUESS] the Kotlin selector "div.col-md-12:nth-child(3) > div:nth-child(1) > a:nth-child(1)" is the
// download button; translated by index below, with two fallbacks in case the real markup differs.
function findMovieDownloadLink(doc) {
  var cols = selectAll(doc, ".col-md-12");
  if (cols[2]) {
    var firstDiv = elementChildren(cols[2])[0];
    if (firstDiv) {
      var firstA = elementChildren(firstDiv).filter(function(c) { return c.tag === "a"; })[0];
      if (firstA && attr(firstA, "href")) return attr(firstA, "href");
    }
  }
  // fallback 1: a link to an actual video file anywhere on the page
  var all = selectAll(doc, "a[href]");
  for (var i = 0; i < all.length; i++) {
    var h = attr(all[i], "href");
    if (/\.(mkv|mp4|avi|webm|mov|m3u8)(\?|$)/i.test(h)) return h;
  }
  // fallback 2: a link that points at a different host (a mirror/CDN), skipping obvious nav/social links
  var mainHost = (/^(https?:\/\/[^\/]+)/i.exec(MAIN_URL) || [])[1];
  for (var j = 0; j < all.length; j++) {
    var h2 = attr(all[j], "href");
    if (!h2 || h2.charAt(0) === "#") continue;
    if (/^https?:\/\//i.test(h2) && h2.indexOf(mainHost) !== 0 &&
        !/facebook|twitter|t\.me|telegram|instagram|whatsapp/i.test(h2)) return h2;
  }
  return null;
}

function loadMovie(url) {
  return getDoc(url, MAIN_URL + "/m").then(function(doc) {
    if (!doc) return null;
    var title = text(selectFirst(doc, ".movie-detail-content h3"));
    var link = findMovieDownloadLink(doc);
    if (!link) { log("  no download link found on the movie page"); return null; }
    return { title: title, url: absUrl(url, link) };
  });
}

// =========================================================================
// Series — search (POST /search, term + types=s) -> season list -> season page -> episode link
// =========================================================================
function parseSeriesResults(doc) {
  var anchors = selectAll(doc, ".moviesearchiteam a");
  var out = [];
  anchors.forEach(function(a) {
    var href = attr(a, "href");
    var title = text(selectFirst(a, ".searchtitle")) || text(a);
    if (!href || !title) return;
    out.push({ title: title, url: absUrl(MAIN_URL, href) });
  });
  return out;
}

function searchSeries(query) {
  var body = "term=" + encodeURIComponent(query) + "&types=s";
  return postDoc(MAIN_URL + "/search", MAIN_URL + "/s", body).then(function(doc) {
    if (!doc) return [];
    var items = parseSeriesResults(doc);
    log("  search \"" + query + "\": " + items.length + " result(s)");
    return items;
  });
}

// season anchors, oldest-first (the Kotlin code reverses the table's rows, which list newest-first)
function getSeasonLinks(doc) {
  var anchors = selectAll(doc, "table.table a");
  var out = anchors.map(function(a) { return attr(a, "href"); }).filter(Boolean);
  return out.reverse();
}

// [GUESS] episode entries: ".card" blocks, or anything with a background-image inline style
function getEpisodeEntries(doc) {
  var cards = selectAll(doc, ".card");
  var bg = selectAll(doc, "[style*=background-image]");
  var all = cards.concat(bg.filter(function(b) { return cards.indexOf(b) < 0; }));
  return all;
}

function parseEpisode(entry, baseUrl) {
  var name = text(selectFirst(entry, "h5")) || text(selectFirst(entry, "h4")) || "Episode";
  var a = selectFirst(entry, ".mt-2 h5 a") || selectFirst(entry, "a.btn") || selectFirst(entry, "h5 a") || selectFirst(entry, "a");
  var href = a ? attr(a, "href") : "";
  if (!href) return null;
  return { name: name, url: absUrl(baseUrl, href) };
}

function loadSeasonEpisode(seasonUrl, episodeNum) {
  return getDoc(seasonUrl, MAIN_URL + "/s").then(function(doc) {
    if (!doc) return null;
    var entries = getEpisodeEntries(doc);
    var num = 0;
    for (var i = 0; i < entries.length; i++) {
      var ep = parseEpisode(entries[i], seasonUrl);
      if (!ep) continue;
      num++;
      if (num === episodeNum) return ep;
    }
    log("  season page has " + num + " episode(s) with a link");
    return null;
  });
}

function loadSeries(url, season, episode) {
  return getDoc(url, MAIN_URL + "/s").then(function(doc) {
    if (!doc) return null;
    var title = text(selectFirst(doc, ".movie-detail-content-test h3")) || text(selectFirst(doc, ".movie-detail-content h3"));
    var seasonLinks = getSeasonLinks(doc);
    log("  seasons found: " + seasonLinks.length);
    var seasonHref = seasonLinks[season - 1];
    if (!seasonHref) { log("  season " + season + " not found"); return null; }

    return loadSeasonEpisode(absUrl(url, seasonHref), episode).then(function(ep) {
      if (!ep) return null;
      return { title: title, episodeName: ep.name, url: ep.url };
    });
  });
}

// =========================================================================
// Entry point
// =========================================================================
function makeStream(url, title) {
  return {
    name: "Dflix",
    title: title,
    url: url,
    quality: qualityOf(title),
    headers: {
      "User-Agent": UA,
      "Referer": MAIN_URL + "/"
    }
  };
}

function getStreams(tmdbId, mediaType, season, episode) {
  var isMovie = mediaType === "movie";
  season = parseInt(season, 10) || 1;
  episode = parseInt(episode, 10) || 1;

  log("========== getStreams ==========");
  log("  tmdbId=" + tmdbId + " mediaType=" + mediaType + " S" + season + "E" + episode);

  return getTmdbInfo(tmdbId, isMovie ? "movie" : "tv").then(function(info) {
    if (!info || !info.title) { log("no title from TMDB"); return []; }
    log("  TMDB: \"" + info.title + "\" (" + info.year + ")");

    if (isMovie) {
      return searchMovies(info.title).then(function(items) {
        var pick = pickBest(items, info.title, info.year);
        if (!pick) { log("no match found"); return []; }
        return loadMovie(pick.url).then(function(res) {
          if (!res) return [];
          var label = res.title || pick.title;
          return [makeStream(res.url, label)];
        });
      });
    }

    return searchSeries(info.title).then(function(items) {
      var pick = pickBest(items, info.title, info.year);
      if (!pick) { log("no match found"); return []; }
      return loadSeries(pick.url, season, episode).then(function(res) {
        if (!res) return [];
        var tag = "S" + (season < 10 ? "0" : "") + season + "E" + (episode < 10 ? "0" : "") + episode;
        var label = (res.title || pick.title) + " " + tag + (res.episodeName ? " - " + res.episodeName : "");
        return [makeStream(res.url, label)];
      });
    });
  }).catch(function(e) {
    log("outer exception: " + e.message);
    return [];
  });
}

module.exports = {
  getStreams: getStreams,
  // used only by test-discoveryftp.js
  _internals: {
    searchMovies: searchMovies, searchSeries: searchSeries, loadMovie: loadMovie, loadSeries: loadSeries,
    getSeasonLinks: getSeasonLinks, getEpisodeEntries: getEpisodeEntries, parseEpisode: parseEpisode,
    parseMovieCards: parseMovieCards, parseSeriesResults: parseSeriesResults, pickBest: pickBest
  }
};
