// netout.js - NetOut (netout.pages.dev) for Nuvio
// Follows the site's own order (from its page code). Every server is returned as its own stream, so you can switch servers.
//   1. default   raw GitHub  hls/movie/<tmdb>            or  hls/tv/<tmdb>/S<season>.json -> [episode]
//   2. extra     raw GitHub  orion | bigbang | kisskh /movie/<tmdb>   or  .../tv/<tmdb>/S<season>.json -> [episode]
//   3. fallback  embed.vidrift.net player page (BigBang HLS + Orion dubs)      <- only when 1 and 2 found nothing
// The GitHub files are the "servers that can be changed": the repo owner edits them (and evdomain.txt, the host used for
// every /hls3/ link) and this script follows, with nothing to update here.
"use strict";

// ====== EDIT IF NEEDED ======
var RAW = "https://raw.githubusercontent.com/Watchout2025/api/refs/heads/main/";
var EV_DOMAIN_FALLBACK = "https://2zo6sb3myz7fapc.pixelstreama.biz";   // used only if evdomain.txt cannot be read
var ALWAYS_ADD_VIDRIFT = false;   // true = also list the Vidrift servers when GitHub already had a stream
var PLAYER_ORIGIN = "https://vidout.pages.dev";   // the site's own player; used as Referer/Origin for these links
// =============================

var UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";

function log(m) { console.log("[NetOut] " + m); }

function withTimeout(promise, ms, fallback) {
  return new Promise(function(resolve) {
    var done = false;
    var t = setTimeout(function() { if (!done) { done = true; resolve(fallback); } }, ms);
    promise.then(function(v) { if (!done) { done = true; clearTimeout(t); resolve(v); } },
                 function() { if (!done) { done = true; clearTimeout(t); resolve(fallback); } });
  });
}

async function rawText(path, cacheBust) {
  var url = RAW + path + (cacheBust ? "?t=" + Date.now() : "");
  var r = await fetch(url, { headers: { "User-Agent": UA, "Cache-Control": "no-cache" } });
  if (!r.ok) return null;
  return (await r.text()).trim();
}

// movie: file holds the stream.   tv: S<season>.json maps episode number -> stream
async function lookup(server, mediaType, tmdbId, season, episode) {
  try {
    if (mediaType === "movie") return await rawText(server + "/movie/" + tmdbId, false) || "";
    var t = await rawText(server + "/tv/" + tmdbId + "/S" + season + ".json", true);
    if (!t) return "";
    var d = JSON.parse(t);
    return String(d[episode] || "").trim();
  } catch (e) { log(server + ": " + e.message); return ""; }
}

// evdomain.txt: the host of every ".../hls3/..." link (the site reads it once per load, gives up after 3 s)
var evCache = null;
async function evDomain() {
  if (evCache) return evCache;
  var d = EV_DOMAIN_FALLBACK;
  try {
    var t = await withTimeout(rawText("evdomain.txt", true), 3000, null);
    var m = t && /^(https:\/\/[^\/\s]+)/i.exec(t);
    if (m) d = m[1];
  } catch (e) {}
  evCache = d;
  return d;
}
async function applyEvDomain(url) {
  var m = /^(https?:\/\/[^\/]+)(\/.*)$/i.exec(url);
  if (!m || m[2].indexOf("/hls3/") < 0) return url;
  return (await evDomain()) + m[2];
}

function playHeaders() { return { "User-Agent": UA, "Referer": PLAYER_ORIGIN + "/", "Origin": PLAYER_ORIGIN }; }
function qualityOf(u) {
  var m = /(2160|1440|1080|720|480|360)\s*p?/i.exec(u || "");
  return m ? m[1] + "p" : "Auto";
}

// same liveness test the site runs on the default stream (dead -> fall through to the next server)
async function alive(url) {
  try {
    var r = await fetch(url, { headers: { "User-Agent": UA } });
    var type = (r.headers.get("content-type") || "").toLowerCase();
    var ok = false;
    if (r.status === 401 || r.status === 403) ok = true;
    else if (!r.ok) ok = false;
    else if (type.indexOf("text/html") >= 0) ok = false;
    else if (/\.m3u8/i.test(url) || type.indexOf("mpegurl") >= 0) ok = (await r.text()).replace(/^\s+/, "").indexOf("#EXTM3U") === 0;
    else { ok = true; try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {} }
    return ok;
  } catch (e) { return false; }
}

// what the site does with the default key
function classifyDefault(key) {
  var k = String(key || "").trim();
  if (!k) return { skip: "empty" };
  var low = k.toLowerCase();
  if (low.indexOf("kisskh.megaplay") >= 0) return { skip: "kisskh.megaplay embed (a web page, not a stream)" };
  if (low.indexOf("bigf.imostatic") >= 0) return { skip: "bigf.imostatic (the site ignores it)" };
  if (/\.txt($|\?)/.test(low)) return { skip: ".txt" };
  if (!/^https?:\/\//i.test(k)) return { skip: /\.(mp4|m3u8)/i.test(low) ? "bare filename (only the site's own player can expand it)" : "file code (needs the RPM player)" };
  if (k.indexOf("#") >= 0) return { skip: "embed page with # key (a web player, not a stream)" };
  if (/\.mp4($|\?)/.test(low) || low.indexOf(".m3u8") >= 0 || low.indexOf("/hls3/") >= 0 || low.indexOf("/hls/") >= 0 || low.indexOf("/play") >= 0) return { url: k };
  return { skip: "not a recognised stream link" };
}

// the extra servers are used when "a plain http(s) URL, no # key"
function classifyExtra(key) {
  var k = String(key || "").trim();
  if (!k || k.indexOf("#") >= 0 || !/^https?:\/\//i.test(k)) return null;
  if (k.toLowerCase().indexOf("kisskh.megaplay") >= 0) return null;
  return k;
}

function entry(name, label, url) {
  return { name: "NetOut " + name, title: label + " | " + (/\.m3u8/i.test(url) ? "HLS" : "MP4"), url: url, quality: qualityOf(url), headers: playHeaders(), subtitles: [] };
}

// ---------------- Vidrift fallback (the whole vidrift.js module) ----------------
var vidrift = (function() {
  // vidrift.js - embed.vidrift.net for Nuvio (from the captured player page + API calls)
  // One request to the player page gives every server it knows (the page's own embedMeta):
  //   BigBang  -> HLS master (cdn=e1) + fallback (cdn=pl) + subtitles
  //   Orion    -> one entry per audio dub (Original/Hindi/Tamil/...): mp4 (302 -> signed CDN file) or HLS
  //   others   -> /api/source/...&provider=<name> (the page tries vela/atlas first; blocked by Cloudflare in the capture)
  // Every server is returned as its own stream, so you can switch servers by picking another entry in Nuvio.

  // ====== EDIT IF NEEDED ======
  var EMBED = "https://embed.vidrift.net";
  var PARENT = "netout.pages.dev";
  var EXTRA_PROVIDERS = ["vela", "atlas"];   // set to [] to skip them (they answered 403 in the capture)
  // Cloudflare: if the player page answers 403 "Attention Required", paste the cf_clearance value from your browser
  // here (it only works with the same User-Agent and IP it was issued to), or set it as "cf_clearance" in Nuvio settings.
  var CF_CLEARANCE = "";
  // =============================

  // the User-Agent from the capture (a cf_clearance cookie is bound to it)
  var UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36";

  function log(m) { console.log("[Vidrift] " + m); }

  function cookieHeader() {
    var v = CF_CLEARANCE;
    try { var s = (typeof globalThis !== "undefined" && globalThis.SCRAPER_SETTINGS) || {}; if (s.cf_clearance) v = String(s.cf_clearance).trim(); } catch (e) {}
    return v ? "cf_clearance=" + v : "";
  }
  function pageHeaders(referer) {
    var h = { "User-Agent": UA, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "en-GB,en;q=0.8", "Referer": referer };
    var c = cookieHeader();
    if (c) h["Cookie"] = c;
    return h;
  }
  function playHeaders() { return { "User-Agent": UA, "Referer": EMBED + "/", "Origin": EMBED }; }

  function withTimeout(promise, ms, fallback) {
    return new Promise(function(resolve) {
      var done = false;
      var t = setTimeout(function() { if (!done) { done = true; resolve(fallback); } }, ms);
      promise.then(function(v) { if (!done) { done = true; clearTimeout(t); resolve(v); } },
                   function() { if (!done) { done = true; clearTimeout(t); resolve(fallback); } });
    });
  }

  function absUrl(u) {
    u = String(u || "").trim();
    if (!u) return "";
    if (/^https?:\/\//i.test(u)) return u;
    if (u.indexOf("//") === 0) return "https:" + u;
    return EMBED + (u[0] === "/" ? "" : "/") + u;
  }

  // pull `var <name> = {...}` / `[...]` out of the page's inline script (string-aware bracket matching)
  function extractJson(html, name) {
    var i = html.indexOf(name);
    if (i < 0) return null;
    var eq = html.indexOf("=", i);
    if (eq < 0) return null;
    var p = eq + 1;
    while (p < html.length && /\s/.test(html[p])) p++;
    var open = html[p];
    if (open !== "{" && open !== "[") return null;
    var close = open === "{" ? "}" : "]";
    var depth = 0, inStr = false, esc = false;
    for (var k = p; k < html.length; k++) {
      var c = html[k];
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) { try { return JSON.parse(html.slice(p, k + 1)); } catch (e) { return null; } } }
    }
    return null;
  }

  async function fetchPage(url) {
    var r = await fetch(url, { headers: pageHeaders("https://" + PARENT + "/") });
    var body = await r.text();
    if (r.status === 403 || /attention required|just a moment/i.test(body.slice(0, 1500))) {
      return { blocked: true, status: r.status, html: body };
    }
    return { blocked: false, status: r.status, html: body };
  }

  // movie: /embed/movie/<tmdb>   series: path not captured yet, so the likely forms are tried together
  function playerUrls(tmdbId, mediaType, season, episode) {
    if (mediaType === "movie") return [EMBED + "/embed/movie/" + tmdbId + "?exit=1"];
    return [
      EMBED + "/embed/tv/" + tmdbId + "/" + season + "/" + episode + "?exit=1",
      EMBED + "/embed/tv/" + tmdbId + "?season=" + season + "&episode=" + episode + "&exit=1"
    ];
  }

  async function loadMeta(tmdbId, mediaType, season, episode) {
    var urls = playerUrls(tmdbId, mediaType, season, episode);
    var pages = await Promise.all(urls.map(function(u) { return fetchPage(u).catch(function(e) { return { error: e.message }; }); }));
    var sawBlock = false;
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i];
      if (p.error) { log("player page failed: " + p.error); continue; }
      if (p.blocked) { sawBlock = true; log("player page blocked by Cloudflare (HTTP " + p.status + ") " + urls[i]); continue; }
      var meta = extractJson(p.html, "embedMeta");
      if (!meta) { log("no embedMeta on " + urls[i] + " (HTTP " + p.status + ")"); continue; }
      if (mediaType !== "movie" && meta.type && meta.type !== "tv") continue;
      var subs = extractJson(p.html, "subtitleTracks") || [];
      log("player page ok: " + urls[i].replace(EMBED, ""));
      return { meta: meta, subtitleTracks: subs, url: urls[i] };
    }
    if (sawBlock) throw new Error("Cloudflare blocked the player page. Set CF_CLEARANCE (cf_clearance cookie from your browser, same User-Agent and IP) at the top of vidrift.js or in Nuvio settings.");
    throw new Error("The player page had no stream data for " + mediaType + " " + tmdbId + (mediaType === "movie" ? "" : " S" + season + "E" + episode));
  }

  function langLabel(l) { return String(l || "Subtitle").replace(/\s*·.*$/, ""); }

  function collectSubtitles(meta, subtitleTracks, orionSubs) {
    var out = [], seen = {};
    var add = function(url, label, lang) {
      url = absUrl(url);
      if (!url || seen[url]) return;
      seen[url] = 1;
      out.push({ url: url, language: langLabel(label), default: lang === "en" && !out.some(function(s) { return s.default; }) });
    };
    (meta.bigbangSubtitles || []).forEach(function(s) { add(s.url, s.label, s.lang); });
    (orionSubs || []).forEach(function(s) { add(s.url, s.label, s.lang); });
    (subtitleTracks || []).forEach(function(s) { add(s.url, s.label, s.lang); });
    return out.slice(0, 60);
  }

  // the mp4 endpoint answers 302 -> signed CDN file; resolving it here gives the player the final link
  async function resolveRedirect(url) {
    var r = await fetch(url, { method: "GET", redirect: "manual", headers: { "User-Agent": UA, "Referer": EMBED + "/", "Accept": "*/*", "Range": "bytes=0-", "Cookie": cookieHeader() } });
    var loc = r.headers.get("location");
    try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {}
    return loc ? absUrl(loc) : null;
  }

  async function extraProvider(meta, mediaType, tmdbId, name) {
    if (mediaType !== "movie" || !meta.playbackToken) return [];   // series path not captured
    var url = EMBED + "/api/source/movie/" + tmdbId + "?token=" + encodeURIComponent(meta.playbackToken) + "&provider=" + name + "&parent=" + PARENT;
    var r = await fetch(url, { headers: pageHeaders(EMBED + "/embed/movie/" + tmdbId + "?exit=1") });
    var body = await r.text();
    if (!r.ok) { log("provider " + name + ": HTTP " + r.status); return []; }
    var urls = [], m;
    var clean = body.replace(/\\\//g, "/");
    var re = /https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)[^\s"'<>\\]*/g;
    while ((m = re.exec(clean)) !== null) if (urls.indexOf(m[0]) < 0) urls.push(m[0]);
    log("provider " + name + ": " + urls.length + " stream url(s)");
    return urls.map(function(u) { return { name: name, url: u }; });
  }

  async function getStreams(tmdbId, mediaType, season, episode) {
    var isMovie = mediaType === "movie";
    season = parseInt(season, 10) || 1;
    episode = parseInt(episode, 10) || 1;
    log(mediaType + " " + tmdbId + (isMovie ? "" : " S" + season + "E" + episode));

    var page = await loadMeta(tmdbId, mediaType, season, episode);
    var meta = page.meta;
    var orion = meta.orionStreams || [];
    log("servers: BigBang=" + (meta.bigbangUrl ? "yes" : "no") + ", Orion=" + orion.length + " (" + orion.map(function(o) { return o.name; }).join(", ") + ")");

    // everything that needs a request runs together
    var firstOrion = orion[0];
    var subsPromise = firstOrion && firstOrion.subtitleListUrl
      ? withTimeout(fetch(absUrl(firstOrion.subtitleListUrl), { headers: pageHeaders(page.url) }).then(function(r) { return r.ok ? r.json() : null; }).then(function(j) { return (j && j.tracks) || []; }), 4000, [])
      : Promise.resolve([]);
    var orionPromises = orion.map(function(o) {
      var u = absUrl(o.url);
      if (o.type === "mp4") return withTimeout(resolveRedirect(u), 5000, null).then(function(final) { return { o: o, url: final || u, resolved: !!final }; });
      return Promise.resolve({ o: o, url: u, resolved: false });
    });
    var extraPromises = EXTRA_PROVIDERS.map(function(p) { return withTimeout(extraProvider(meta, mediaType, tmdbId, p), 6000, []); });

    var results = await Promise.all([subsPromise, Promise.all(orionPromises), Promise.all(extraPromises)]);
    var subtitles = collectSubtitles(meta, page.subtitleTracks, results[0]);
    var out = [];

    if (meta.bigbangUrl) out.push({ name: "Vidrift BigBang", title: "BigBang | HLS (all qualities, audio and subtitles)", url: meta.bigbangUrl, quality: "Auto", headers: playHeaders(), subtitles: subtitles });
    if (meta.bigbangFallback && meta.bigbangFallback !== meta.bigbangUrl) out.push({ name: "Vidrift BigBang 2", title: "BigBang | HLS fallback server", url: meta.bigbangFallback, quality: "Auto", headers: playHeaders(), subtitles: subtitles });

    results[1].forEach(function(x) {
      var o = x.o;
      var res = (o.rungs && o.rungs[0] && o.rungs[0].height) ? o.rungs[0].height + "p" : "Auto";
      out.push({
        name: "Vidrift " + (o.name || "Orion"),
        title: (o.name || "Orion") + " | " + (o.type === "mp4" ? "MP4" : "HLS") + (x.resolved ? "" : " (via player)"),
        url: x.url,
        quality: res,
        headers: playHeaders(),
        subtitles: subtitles
      });
    });

    results[2].forEach(function(list) {
      list.forEach(function(s) {
        out.push({ name: "Vidrift " + s.name, title: s.name + " | " + (/\.m3u8/i.test(s.url) ? "HLS" : "MP4"), url: s.url, quality: "Auto", headers: playHeaders(), subtitles: subtitles });
      });
    });

    if (!out.length) throw new Error("The player page listed no playable servers");
    log("returning " + out.length + " stream(s)");
    return out;
  }

  return { getStreams: getStreams };

})();

async function getStreams(tmdbId, mediaType, season, episode) {
  var isMovie = mediaType === "movie";
  season = parseInt(season, 10) || 1;
  episode = parseInt(episode, 10) || 1;
  log(mediaType + " " + tmdbId + (isMovie ? "" : " S" + season + "E" + episode));

  // all GitHub lookups at once
  var servers = ["hls", "orion", "bigbang", "kisskh"];
  var keys = await Promise.all(servers.map(function(s) { return withTimeout(lookup(s, mediaType, tmdbId, season, episode), 6000, ""); }));
  var found = {};
  servers.forEach(function(s, i) { found[s] = keys[i]; });
  log("github keys: " + servers.map(function(s) { return s + "=" + (found[s] ? "yes" : "no"); }).join(" "));

  var out = [];

  // 1) default server (checked for life first, like the site)
  var def = classifyDefault(found.hls);
  if (found.hls && def.skip) log("default key skipped: " + def.skip);
  if (def.url) {
    var u = await applyEvDomain(def.url);
    var ok = await withTimeout(alive(u), 5000, false);
    log("default stream " + (ok ? "alive" : "DEAD") + ": " + u.slice(0, 90));
    if (ok) out.push(entry("Default", "Default server", u));
  }

  // 2) orion / bigbang / kisskh
  var names = { orion: "Orion", bigbang: "Big Bang", kisskh: "KissKH" };
  ["orion", "bigbang", "kisskh"].forEach(function(s) {
    var k = classifyExtra(found[s]);
    if (k) out.push(entry(names[s], names[s] + " server", k));
    else if (found[s]) log(s + " key is not a plain stream URL, skipped");
  });

  // 3) Vidrift: the site's last fallback
  if (!out.length || ALWAYS_ADD_VIDRIFT) {
    log(out.length ? "adding Vidrift servers too" : "nothing on GitHub - falling back to Vidrift");
    try {
      var v = await vidrift.getStreams(tmdbId, mediaType, season, episode);
      v.forEach(function(s) { out.push(s); });
    } catch (e) {
      log("Vidrift fallback failed: " + e.message);
      if (!out.length) throw e;
    }
  }

  if (!out.length) throw new Error("No server has a stream for this title");
  log("returning " + out.length + " stream(s): " + out.map(function(s) { return s.name; }).join(", "));
  return out;
}

module.exports = { getStreams: getStreams };
