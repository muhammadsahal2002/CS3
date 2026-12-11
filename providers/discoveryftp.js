// discoveryftp.js - (BDIX) Dflix Movies + Series for Nuvio
// Ported from the Kotlin CloudStream providers DflixMoviesProvider / DflixSeriesProvider
// (movies.discoveryftp.net). Both Kotlin providers treat the link they collect on the detail
// page as the FINAL playable file — loadLinks() just wraps it in an ExtractorLink with no further
// resolving step — so this does the same: one request to find the page, one to read the direct link.
//
// [PARTLY VERIFIED] The series SEASON page is now read from a real capture (see parseEpisodes). Search results and the
// movie page are still unverified. The nth-child-based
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

var VIDEO_EXT = /\.(mkv|mp4|avi|webm|mov|m3u8)(\?|$)/i;

// the page also offers "intent:http://...mkv#Intent;type=video/mp4;end" (an Android app link): turn it back into the plain URL
function cleanHref(href) {
  href = String(href || "").trim();
  if (/^intent:/i.test(href)) href = href.replace(/^intent:/i, "").replace(/#Intent.*$/i, "");
  return href;
}
// file URLs on this CDN contain spaces and brackets ("Hindi Web Series/Panchayat (2020)/Season 4/...")
function encodeFileUrl(u) {
  u = String(u || "").trim();
  try { return encodeURI(decodeURI(u)); } catch (e) { return u.replace(/ /g, "%20"); }
}
function ownText(el) {
  if (!el) return "";
  return decodeEntities(el.children.filter(function(c) { return c.text !== undefined && !c.raw; }).map(function(c) { return c.text; }).join(" ")).replace(/\s+/g, " ").trim();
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

// Every real file link on the page: <a href="http(s)://.../Name.1080p.mkv">. Folder links ("Browse In CDN"),
// IMDb/search links and the "intent:" duplicates are not video files, so they can never be picked.
function collectVideoLinks(doc, baseUrl) {
  var out = [], seen = {};
  selectAll(doc, "a[href]").forEach(function(a) {
    var raw = cleanHref(attr(a, "href"));
    if (!raw || !VIDEO_EXT.test(raw)) return;
    var url = encodeFileUrl(absUrl(baseUrl, raw));
    if (seen[url]) return;
    seen[url] = 1;
    var badge = selectFirst(a, ".badge");
    out.push({ url: url, file: decodeURIComponent(url.split("?")[0].split("/").pop() || ""), size: text(badge) });
  });
  return out;
}

function loadMovie(url) {
  return getDoc(url, MAIN_URL + "/m").then(function(doc) {
    if (!doc) return null;
    var title = text(selectFirst(doc, ".movie-detail-content h3")) || text(selectFirst(doc, "h3"));
    var links = collectVideoLinks(doc, url);
    log("  movie page: " + links.length + " file link(s)");
    if (!links.length) {
      // [GUESS] no direct file link: the Kotlin download button (3rd .col-md-12 > first div > first a), but only if it is a real file
      var cols = selectAll(doc, ".col-md-12");
      var firstDiv = cols[2] ? elementChildren(cols[2])[0] : null;
      var firstA = firstDiv ? elementChildren(firstDiv).filter(function(c) { return c.tag === "a"; })[0] : null;
      var h = firstA ? cleanHref(attr(firstA, "href")) : "";
      if (h && !/imdb|^#/i.test(h) && !/\/$/.test(h)) links.push({ url: encodeFileUrl(absUrl(url, h)), file: "", size: "" });
    }
    if (!links.length) { log("  no download link found on the movie page"); return null; }
    return { title: title, links: links };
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

// season links: /s/view/<series id>/<season number>  (the page also has "Browse In CDN" / IMDb links in a table - not these)
function getSeasonLinks(doc, baseUrl) {
  var byNum = {};
  selectAll(doc, "a[href]").forEach(function(a) {
    var m = /\/s\/view\/(\d+)\/(\d+)\/?$/.exec(attr(a, "href"));
    if (m) byNum[parseInt(m[2], 10)] = absUrl(baseUrl, attr(a, "href"));
  });
  return byNum;
}

// episodes: <h5>S4 | EP 1 <a href="http://cdn2.../Show.S04.E01.1080p.mkv">size</a></h5> <h2><a href="intent:..."><h4>Episode name ...
function parseEpisodes(doc, baseUrl) {
  var out = [];
  var seen = {};

  selectAll(doc, "h5").forEach(function(h5) {
    var h5text = text(h5);

    // Season from the heading — matches "S3 |", "S1 | EP 1", "S03 | EP 3".
    var sm = /(?:^|\|)\s*S\s*(\d+)\s*(?:\||$)/i.exec(h5text);
    var season = sm ? parseInt(sm[1], 10) : null;
    if (season === null) return;

    // Collect every real video-file anchor in the same episode block.
    var box = h5.parent;
    var videoAnchors = [];
    selectAll(h5, "a[href]").forEach(function(a) {
      if (VIDEO_EXT.test(cleanHref(attr(a, "href")))) videoAnchors.push(a);
    });
    if (!videoAnchors.length && box) {
      selectAll(box, "a[href]").forEach(function(a) {
        if (VIDEO_EXT.test(cleanHref(attr(a, "href")))) videoAnchors.push(a);
      });
    }
    if (!videoAnchors.length) return;      // no playable file → not an episode card

    var href = cleanHref(attr(videoAnchors[0], "href"));
    var url  = encodeFileUrl(absUrl(baseUrl, href));
    var file = decodeURIComponent(url.split("?")[0].split("/").pop() || "");

    // Episode number — try in order:
    //   1. "<h4>Episode N" (S2/S3/S4 pages)
    //   2. "EP N" in the heading (S1 pages)
    //   3. filename "S3 E105", "E05", ".105."
    var epNum = null;
    var h4 = box ? selectFirst(box, "h4") : null;
    if (h4) {
      var hm = /\b(?:Episode|Ep\.?)\s*(\d+)/i.exec(text(h4));
      if (hm) epNum = parseInt(hm[1], 10);
    }
    if (epNum === null) {
      var em = /\bEP\s*(\d+)/i.exec(h5text);
      if (em) epNum = parseInt(em[1], 10);
    }
    if (epNum === null) {
      var fm = /(?:^|[\s._-])S\d+\s*E(\d+)/i.exec(file) ||
               /(?:^|[\s._-])E(\d+)(?:[\s._-]|\.)/i.exec(file) ||
               /(?:^|[\s._-])(\d{1,4})\.(?:1080|720|480)/i.exec(file);
      if (fm) epNum = parseInt(fm[1], 10);
    }
    if (epNum === null || isNaN(epNum)) return;

    // Episode name: <h4> text up to first child element (the badges div)
    var epName = "";
    if (h4) {
      var parts = [];
      for (var i = 0; i < h4.children.length; i++) {
        var c = h4.children[i];
        if (c.tag) break;
        if (c.text !== undefined) parts.push(c.text);
      }
      epName = decodeEntities(parts.join(" ")).replace(/\s+/g, " ").trim();
    }

    var key = season + ":" + epNum;
    if (seen[key]) return;
    seen[key] = 1;

    out.push({
      season: season,
      episode: epNum,
      name: epName,
      size: text(selectFirst(h5, ".badge")),
      url: url,
      file: file
    });
  });

  return out;
}

function episodesFor(doc, baseUrl, season, episode) {
  var all = parseEpisodes(doc, baseUrl);
  var hits = all.filter(function(e) {
    return e.episode === episode && (e.season === null || e.season === season);
  });
  log("  " + all.length + " episode(s) on the page, " + hits.length + " match S" + season + "E" + episode);
  if (!all.length) {
    log("  WARN: 0 episodes parsed. First 5 h5 texts on page:");
    selectAll(doc, "h5").slice(0, 5).forEach(function(h) {
      log("    " + JSON.stringify(text(h).slice(0, 120)));
    });
  }
  return hits;
}
function loadSeries(url, season, episode) {
  var idMatch = /\/s\/view\/(\d+)(?:\/(\d+))?/.exec(url);
  var seriesId = idMatch ? idMatch[1] : null;
  var twoDigits = function(n) { return (n < 10 ? "0" : "") + n; };

  var fromSeasonPage = function(seasonUrl, title) {
    return getDoc(seasonUrl, MAIN_URL + "/s").then(function(doc) {
      if (!doc) return null;
      var t = text(selectFirst(doc, ".movie-detail-content-test h3")) || title;
      var hits = episodesFor(doc, seasonUrl, season, episode);
      return hits.length ? { title: t, episodes: hits } : null;
    });
  };

  // the search result may already be the season page
  if (idMatch && idMatch[2] && parseInt(idMatch[2], 10) === season) return fromSeasonPage(url, "");

  return getDoc(url, MAIN_URL + "/s").then(function(doc) {
    if (!doc) return null;
    var title = text(selectFirst(doc, ".movie-detail-content-test h3")) || text(selectFirst(doc, ".movie-detail-content h3"));
    var seasons = getSeasonLinks(doc, url);
    log("  seasons listed: " + Object.keys(seasons).sort(function(a, b) { return a - b; }).join(",") + " (series id " + seriesId + ")");

    // episodes may already be on this page (it shows one season)
    var here = episodesFor(doc, url, season, episode);
    if (here.length) return { title: title, episodes: here };

    var seasonUrl = seasons[season] || (seriesId && !Object.keys(seasons).length ? MAIN_URL + "/s/view/" + seriesId + "/" + twoDigits(season) : null);
    if (!seasonUrl) { log("  season " + season + " not found"); return null; }
    return fromSeasonPage(seasonUrl, title);
  });
}

// =========================================================================
// Entry point
// =========================================================================
function makeStream(url, title, fileName, size) {
  var q = qualityOf(fileName || url);
  return {
    name: "Dflix",
    title: title + (q !== "Auto" ? " | " + q : "") + (size ? " | " + size : ""),
    url: url,
    quality: q,
    headers: {
      "User-Agent": UA,
      "Referer": MAIN_URL + "/"
    }
  };
}

function sortByQuality(list) {
  var rank = function(x) { return parseInt(x.quality, 10) || 0; };
  return list.sort(function(a, b) { return rank(b) - rank(a); });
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
          return sortByQuality(res.links.map(function(l) { return makeStream(l.url, label, l.file, l.size); }));
        });
      });
    }

    return searchSeries(info.title).then(function(items) {
      var pick = pickBest(items, info.title, info.year);
      if (!pick) { log("no match found"); return []; }
      return loadSeries(pick.url, season, episode).then(function(res) {
        if (!res) return [];
        var tag = "S" + (season < 10 ? "0" : "") + season + "E" + (episode < 10 ? "0" : "") + episode;
        return sortByQuality(res.episodes.map(function(e) {
          var label = (res.title || pick.title) + " " + tag + (e.name ? " - " + e.name : "");
          return makeStream(e.url, label, e.file, e.size);
        }));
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
    getSeasonLinks: getSeasonLinks, parseEpisodes: parseEpisodes, episodesFor: episodesFor, collectVideoLinks: collectVideoLinks,
    parseMovieCards: parseMovieCards, parseSeriesResults: parseSeriesResults, pickBest: pickBest, parseHtml: parseHtml
  }
};
