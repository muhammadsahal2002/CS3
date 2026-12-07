// primevideo.js – Prime Video (pv) – Headless Token Version
"use strict";

var TMDB_API_KEY = "439c478a771f35c05022f9feabcca01c";
var TMDB_BASE = "https://api.themoviedb.org/3";
var CF_URL = "https://nftoken.taharimbadhon27.workers.dev/";
var CF_KEY = "wx9am76cgk";

var UA = "Mozilla/5.0 (Linux; Android 12; SM-M025F Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/151.0.7922.85 Mobile Safari/537.36 /OS.Gatu v3.1";

var usertoken = "";
var tokenFetchedAt = 0;
var TOKEN_TTL_MS = 30 * 60 * 1000; // 30 mins cache

function log(msg) { console.log("[PrimePV] " + msg); }

// ---------- Headless Token Fetcher (From Cloudflare KV) ----------
async function fetchToken() {
    var now = Date.now();
    if (usertoken && (now - tokenFetchedAt) < TOKEN_TTL_MS) return usertoken;

    try {
        var r = await fetch(CF_URL, { headers: { "x-key": CF_KEY } });
        if (!r.ok) throw new Error("HTTP " + r.status);
        var j = JSON.parse(await r.text());
        var rec = j.record || j;

        if (!rec || !rec.usertoken) {
            throw new Error("No token found in CF KV. Open Netflix plugin and enter an OTP first.");
        }
        if (rec.expiry && rec.expiry <= now) {
            throw new Error("Token in CF has expired. Refresh the OTP in Netflix plugin.");
        }

        usertoken = rec.usertoken;
        tokenFetchedAt = now;
        log("Token OK (cached 30m): " + usertoken.substring(0, 20) + "...");
        return usertoken;
    } catch (e) {
        throw new Error("Prime Video Auth Error: " + e.message);
    }
}

// Auto-retry once with a fresh token if anything downstream fails
function withTokenRetry(fn) {
    return fn().catch(function(e) {
        log("Retrying with fresh token: " + (e && e.message ? e.message : String(e)));
        usertoken = "";
        tokenFetchedAt = 0;
        return fetchToken().then(function() {
            return fn();
        });
    });
}

// ---------- Title & Language Helpers ----------
function normalizeTitleForSearch(str) {
    return String(str || "").replace(/[^a-zA-Z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function langPriority(title) {
    var t = (title || "").toLowerCase();
    if (/\bhindi\b/.test(t)) return 100;
    if (/\benglish\b/.test(t)) return 90;
    if (!/\b(tamil|telugu|malayalam|kannada|bengali|marathi)\b/.test(t)) return 50;
    return 10;
}

function getTmdbInfo(tmdbId, mediaType) {
    var url = TMDB_BASE + "/" + (mediaType === "movie" ? "movie" : "tv") +
        "/" + tmdbId + "?api_key=" + TMDB_API_KEY + "&append_to_response=alternative_titles";
    return fetch(url)
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(d) {
            if (!d) throw new Error("TMDB failed");
            var title = d.title || d.name;
            var year = d.release_date ? d.release_date.substring(0,4) :
                       (d.first_air_date ? d.first_air_date.substring(0,4) : "");
            return { title: title, year: year, originalTitle: d.original_title || d.original_name || "", titles: tmdbTitles(d) };
        });
}

function tmdbTitles(d) {
  var list = [d.title || d.name, d.original_title || d.original_name];
  var alt = d.alternative_titles ? (d.alternative_titles.titles || d.alternative_titles.results || []) : [];
  alt.forEach(function(a) {
    if (a && a.title && /^(IN|US|GB)$/.test(a.iso_3166_1 || "") && list.length < 12) list.push(a.title);
  });
  var out = [];
  list.forEach(function(t) { if (t && out.indexOf(t) < 0) out.push(t); });
  return out;
}

// ---------- Smart Selection ----------
var SEL_TAG_RE = /^(hindi|english|tamil|telugu|malayalam|kannada|bengali|marathi|punjabi|gujarati|urdu|dubbed|dual audio|multi audio|\d{4}|season\s*\d+|s\d+|part\s*\d+)\b/i;
var SEL_STOP = { the: 1, a: 1, an: 1, and: 1 };

function selClean(t) {
  t = String(t || "");
  var prev;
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
  var a = selTokens(selClean(candTitle));
  if (!a.length) return 0;
  var best = 0;
  for (var i = 0; i < wants.length; i++) {
    var b = selTokens(wants[i]);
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
function selYearBonus(itemYear, year, isMovie) {
  var a = parseInt(itemYear, 10), b = parseInt(year, 10);
  if (!a || !b) return 0;
  if (a === b) return 40;
  if (isMovie) return Math.abs(a - b) === 1 ? 15 : -30;
  return -5;
}

// ---------- TV Site Endpoints (ott="pv") ----------
function headers(xhr) {
    return {
        "User-Agent": UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-GB,en-US;q=0.9,en;q=0.8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
        "Connection": "keep-alive",
        "ott": "pv",
        "usertoken": usertoken,
        "X-Requested-With": xhr || "NetmirrorNewTV v1.0"
    };
}

function search(query) {
    var url = "https://tv.imgcdn.kim/newtv/search.php?s=" + encodeURIComponent(query);
    return fetch(url, { headers: headers() })
        .then(function(r) { return r.json(); })
        .then(function(data) {
            return data.searchResult || [];
        });
}

function searchWithFallback(originalTitle, year) {
    var normalized = normalizeTitleForSearch(originalTitle);
    return search(originalTitle)
        .then(function(results) {
            if (results && results.length > 0) return results;
            return search(normalized);
        })
        .then(function(results) {
            if (!results || results.length === 0) return [];
            if (year) {
                var filtered = results.filter(function(item) { return item.y === year; });
                if (filtered.length > 0) return filtered;
            }
            return results;
        });
}

function getPost(id) {
    var url = "https://tv.imgcdn.kim/newtv/post.php?id=" + encodeURIComponent(id);
    return fetch(url, { headers: headers() })
        .then(function(r) { return r.json(); })
        .then(function(data) {
            if (!data || (data.status !== "ok" && data.status !== "y")) {
                throw new Error("Post failed");
            }
            return data;
        });
}

function getEpisodes(seasonId) {
    var all = [];
    var page = 1;

    function next() {
        var url = "https://tv.imgcdn.kim/newtv/episodes.php?id=" + encodeURIComponent(seasonId);
        if (page > 1) url += "&page=" + page;

        return fetch(url, { headers: headers() })
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(data) {
                if (!data) return all;
                if (data.episodes) all = all.concat(data.episodes);
                if (data.nextPageShow === 1) {
                    page = data.nextPage || (page + 1);
                    return next();
                }
                return all;
            })
            .catch(function() { return all; });
    }
    return next();
}

function getPlayer(id) {
    var url = "https://tv.imgcdn.kim/newtv/player.php?id=" + encodeURIComponent(id);
    return fetch(url, { headers: headers() })
        .then(function(r) { return r.json(); })
        .then(function(data) {
            if (!data.video_link) throw new Error("No video_link in player response");
            return data;
        });
}

// HLS Master Playlist Parser (for native audio)
function parseAttrs(s) {
  var out = {};
  var re = /([A-Z0-9\-]+)=("[^"]*"|[^,]*)/g;
  var m;
  while ((m = re.exec(s))) {
    var v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function parseMasterPlaylistText(text, masterUrl) {
  var variants = [];
  var subs = [];
  var lines = text.split(/\r?\n/);

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:")) {
      var attrs = parseAttrs(line.slice("#EXT-X-MEDIA:".length));
      if (attrs.TYPE === "SUBTITLES") {
        subs.push({
          name: attrs.NAME || attrs.LANGUAGE || "sub",
          language: attrs.LANGUAGE || "",
          default: attrs.DEFAULT === "YES",
          uri: attrs.URI || ""
        });
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      var attrsStream = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
      var nextUrl = (lines[i + 1] || "").trim();
      if (!nextUrl || nextUrl.startsWith("#")) continue;
      var h = 0;
      if (attrsStream.RESOLUTION && attrsStream.RESOLUTION.indexOf("x") > 0) {
        h = parseInt(attrsStream.RESOLUTION.split("x")[1], 10);
      }
      variants.push({
        bw: parseInt(attrsStream.BANDWIDTH || "0", 10),
        h: h,
        url: new URL(nextUrl, masterUrl).href
      });
    }
  }
  return { variants: variants, subs: subs, masterUrl: masterUrl };
}

async function selectBest(results, info, isMovieType, season) {
  if (!results || !results.length) return null;
  var wants = info.titles || [info.title];
  var pre = results.map(function(it) { return { it: it, s: selTitleScore(it.t, wants) }; });
  pre.sort(function(x, y) { return y.s - x.s; });
  var top = pre.filter(function(x) { return x.s >= 40; }).slice(0, 8);
  if (!top.length) top = pre.slice(0, 4);

  var scored = await Promise.all(top.map(async function(x) {
    var post;
    try { post = await getPost(x.it.id); } catch (e) { return null; }
    var isM = post.type === "m" || (!post.type && !(post.season && post.season.length));
    if (isM !== isMovieType) {
      log("  skip \"" + x.it.t + "\" (wrong type)");
      return null;
    }
    var ts = Math.max(x.s, selTitleScore(post.title || "", wants));
    var iy = post.year || x.it.y;
    var score = ts + selYearBonus(iy, info.year, isMovieType) + Math.round(langPriority(x.it.t) / 10);
    if (!isMovieType) {
      var has = (post.season || []).some(function(s) { 
        var n = parseInt(String(s.s).replace(/^season\s*/i, ""), 10);
        return n === season; 
      });
      if (!has) { log("  skip \"" + x.it.t + "\" (no season " + season + ")"); return null; }
      score += 25;
    }
    var accepted = ts >= 70 || (ts >= 45 && parseInt(iy, 10) === parseInt(info.year, 10));
    return accepted ? { item: x.it, post: post, score: score } : null;
  }));
  var ok = scored.filter(Boolean).sort(function(a, b) { return b.score - a.score; });
  return ok.length ? ok[0] : null;
}

async function pickMatch(results, info, isMovieType, season) {
  var pick = await selectBest(results, info, isMovieType, season);
  if (pick) return pick;
  var tried = {};
  tried[selTokens(info.title).join(" ")] = 1;
  var extra = [info.originalTitle].concat((info.titles || []).slice(2, 4));
  for (var i = 0; i < extra.length; i++) {
    var q = extra[i];
    var key = selTokens(q).join(" ");
    if (!q || !key || tried[key]) continue;
    tried[key] = 1;
    var r2 = [];
    try { r2 = await search(q); } catch (e) {}
    pick = await selectBest(r2, info, isMovieType, season);
    if (pick) return pick;
  }
  throw new Error("No matching for \"" + info.title + "\"");
}

// ---------- Main getStreams ----------
function getStreams(tmdbId, mediaType, season, episode) {
    return withTokenRetry(function() {
        return getStreamsInner(tmdbId, mediaType, season, episode);
    });
}

function getStreamsInner(tmdbId, mediaType, season, episode) {
    season = parseInt(season, 10) || 1;
    episode = parseInt(episode, 10) || 1;

    return fetchToken()
        .then(function() {
            return getTmdbInfo(tmdbId, mediaType);
        })
        .then(function(tmdbInfo) {
            var title = tmdbInfo.title;
            var year = tmdbInfo.year;
            var isMovieType = (mediaType === "movie");
            log("TMDB Title: " + title + " (" + year + ") [" + (isMovieType ? 'Movie' : 'Series') + "]");

            return searchWithFallback(title, year).catch(function() { return []; }).then(function(results) {
                return pickMatch(results, tmdbInfo, isMovieType, season);
            }).then(function(pick) {
                return { title: title, selected: pick.item, post: pick.post };
            });
        })
        .then(function(ctx) {
            var post = ctx.post;
            var selected = ctx.selected;
            var title = ctx.title;

            var isMovie = (mediaType === "movie");

            if (isMovie) {
                return { contentId: selected.id || post.main_id, post: post };
            }

            // ---- SERIES (handles "t", "tv", etc.) ----
            var seasonList = post.season || [];
            var targetSeasonId = null;
            for (var i = 0; i < seasonList.length; i++) {
                var seasonNum = parseInt(String(seasonList[i].s).replace(/^season\s*/i, ""), 10);
                if (seasonNum === season) {
                    targetSeasonId = seasonList[i].id;
                    break;
                }
            }
            if (!targetSeasonId) {
                throw new Error("Season " + season + " not found");
            }

            return getEpisodes(targetSeasonId).then(function(eps) {
                if (!eps.length) throw new Error("No episodes for season " + season);

                var target = null;
                for (var j = 0; j < eps.length; j++) {
                    var n = parseInt(String(eps[j].ep).replace(/^E/i, ""), 10);
                    if (n === episode) {
                        target = eps[j];
                        break;
                    }
                }
                if (!target) throw new Error("Episode " + episode + " not found");
                return { contentId: target.id, post: post };
            });
        })
        .then(function(ctx) {
            return getPlayer(ctx.contentId).then(function(playerData) {
                return fetch(playerData.video_link, {
                    headers: { "User-Agent": UA, "Referer": "https://net52.cc", "X-Requested-With": "NetmirrorNewTV v1.0" }
                }).then(function(r) { return r.text(); }).then(function(m3u8Text) {
                    var master = parseMasterPlaylistText(m3u8Text, playerData.video_link);
                    var subtitles = master.subs.map(function(s) {
                        return {
                            url: new URL(s.uri, playerData.video_link).href,
                            language: s.name || s.language || "Unknown",
                            default: s.default
                        };
                    });

                    var streamHeaders = {
                        Referer: "https://net52.cc",
                        "User-Agent": UA,
                        "X-Requested-With": "NetmirrorNewTV v1.0"
                    };

                    var streams = [];
                    var cacheBuster = "?t=" + Date.now();

                    for (var k = 0; k < master.variants.length; k++) {
                        var v = master.variants[k];
                        var label = v.h ? v.h + "p" : Math.round(v.bw / 1000) + "kbps";
                        streams.push({
                            name: "Prime Video [" + label + "]",
                            title: "Prime Video - " + label,
                            quality: label,
                            url: playerData.video_link + cacheBuster,
                            headers: streamHeaders,
                            subtitles: subtitles
                        });
                    }

                    if (streams.length === 0) {
                        streams.push({
                            name: "Prime Video [Auto]",
                            title: "Prime Video - Auto",
                            quality: "Auto",
                            url: playerData.video_link + cacheBuster,
                            headers: streamHeaders,
                            subtitles: subtitles
                        });
                    }

                    return streams;
                });
            });
        })
        .catch(function(err) {
            log("ERROR: " + (err && err.message ? err.message : String(err)));
            throw err;
        });
}

// Note: No onSettings() is exported.
module.exports = { getStreams: getStreams };