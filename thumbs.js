/* Thumbnails: swap the uploader's picture for a real frame of the video.
   "random"   = one of the three stills YouTube captures itself, always the same one for a given video.
   "replayed" = the most replayed moment, cut from YouTube's own seek-preview sheets. Shows the still until that is found,
                and keeps it when a video has no replay graph.
   Requests go to YouTube only, and the lookups are sent without cookies. */
(() => {
  const Y = globalThis.YTDC;
  if (!Y || !Y.live) return;

  const SRC_RE = /^https:\/\/i\d*\.ytimg\.com\/vi(?:_webp)?\/([\w-]{11})\/([^/?#]+)/;
  const SEL = 'img[src*="ytimg.com/vi/"], img[src*="ytimg.com/vi_webp/"]';
  const CACHE_KEY = "thumbCache";
  const CACHE_MAX = 500;
  const DAY = 86400000;
  const MAX_ACTIVE = 2;
  const BACKOFF_MS = 10 * 60000;

  let mode = "original";
  let observer = null;
  let viewport = null;
  let gen = 0; // bumped when the mode changes, so late async results are dropped
  let cache = {};
  let cacheReady = null;
  let saveTimer = null;
  let active = 0;
  let blockedUntil = 0;
  const queue = [];
  const wanted = new Map(); // video id -> Set of <img> waiting for the replayed frame
  const stills = new Map(); // video id -> Promise<url | null>
  const state = new WeakMap(); // <img> -> { src, id }

  /* ---------------- pure helpers ---------------- */

  function videoOf(src) {
    const m = SRC_RE.exec(src || "");
    if (!m) return null;
    // Chapter pictures (hqdefault_16900.jpg) are real frames already; oar* are vertical Shorts pictures.
    if (/^(hq|mq|sd|maxres)?default_\d+\./.test(m[2]) || /^oar/.test(m[2])) return null;
    return m[1];
  }

  function stillIndex(id) {
    let h = 2166136261;
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
    return ((h >>> 0) % 3) + 1;
  }

  function parseStoryboard(html) {
    const m = html.match(/"playerStoryboardSpecRenderer":\{"spec":("(?:[^"\\]|\\.)*")/);
    if (!m) return null;
    let parts;
    try { parts = JSON.parse(m[1]).split("|"); } catch { return null; }
    if (parts.length < 2) return null;
    const level = parts.length - 2;
    const f = parts[parts.length - 1].split("#");
    const [w, h, count, cols, rows, interval] = f.map(Number);
    if (!(w >= 160 && h > 0 && count > 0 && cols > 0 && rows > 0 && interval > 0) || f.length < 8) return null;
    if (!/^https:\/\/i\d*\.ytimg\.com\//.test(parts[0])) return null;
    return { base: parts[0].replace("$L", level), w, h, count, cols, rows, interval, name: f[6], sigh: f[7] };
  }

  function parseHeat(html) {
    const re = /"startMillis":"?(\d+)"?,"durationMillis":"?(\d+)"?,"intensityScoreNormalized":([\d.eE+-]+)/g;
    const out = [];
    for (let m; (m = re.exec(html)); ) out.push({ at: Number(m[1]) + Number(m[2]) / 2, score: Number(m[3]) });
    return out;
  }

  // Moments YouTube itself labels "Most replayed" on the seek bar.
  function parseLabelled(html) {
    return [...html.matchAll(/"decorationTimeMillis":"?(\d+)/g)].map((m) => Number(m[1]));
  }

  // Best moments first: YouTube's own labels, then the highest points of the graph.
  // The opening always scores high because everyone passes through it, so skip the first and last 5%.
  function peaks(heat, labelled) {
    const cut = Math.ceil(heat.length * 0.05);
    const mid = heat.slice(cut, heat.length - cut);
    if (!mid.length) return [];
    const near = (ms) => mid.reduce((a, b) => (Math.abs(b.at - ms) < Math.abs(a.at - ms) ? b : a)).score;
    const named = labelled.filter((ms) => ms >= mid[0].at && ms <= mid[mid.length - 1].at).sort((a, b) => near(b) - near(a));
    const tops = mid.filter((p, i) => (i === 0 || p.score >= mid[i - 1].score) && (i === mid.length - 1 || p.score > mid[i + 1].score));
    return [...named, ...tops.sort((a, b) => b.score - a.score).map((p) => p.at)].slice(0, 4);
  }

  function tileAt(sb, ms) {
    const i = Math.min(sb.count - 1, Math.max(0, Math.floor(ms / sb.interval)));
    const per = sb.cols * sb.rows;
    const url = `${sb.base.replace("$N", sb.name.replace("$M", Math.floor(i / per)))}&sigh=${encodeURIComponent(sb.sigh)}`;
    return { url, col: (i % per) % sb.cols, row: Math.floor((i % per) / sb.cols), w: sb.w, h: sb.h };
  }

  /* ---------------- pictures ---------------- */

  function loadImage(url, cors) {
    return new Promise((resolve) => {
      const im = new Image();
      if (cors) im.crossOrigin = "anonymous";
      im.onload = () => resolve(im);
      im.onerror = () => resolve(null);
      im.src = url;
    });
  }

  // YouTube answers a missing still with a 120x90 grey placeholder.
  function still(id) {
    if (!stills.has(id)) {
      const n = stillIndex(id);
      stills.set(id, (async () => {
        for (const name of [`hq720_${n}`, `hq${n}`]) {
          const url = `https://i.ytimg.com/vi/${id}/${name}.jpg`;
          const im = await loadImage(url);
          if (im && im.naturalWidth > 120) return url;
        }
        return null;
      })());
    }
    return stills.get(id);
  }

  // Fades and black frames make poor pictures.
  function isDull(im, t) {
    try {
      const c = document.createElement("canvas");
      c.width = 32;
      c.height = 18;
      const g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(im, t.col * t.w, t.row * t.h, t.w, t.h, 0, 0, 32, 18);
      const d = g.getImageData(0, 0, 32, 18).data;
      let sum = 0;
      let sq = 0;
      const n = d.length / 4;
      for (let i = 0; i < d.length; i += 4) {
        const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
        sum += l;
        sq += l * l;
      }
      const mean = sum / n;
      return mean < 18 || Math.sqrt(Math.max(0, sq / n - mean * mean)) < 7;
    } catch {
      return false;
    }
  }

  async function pickTile(sb, times) {
    for (const ms of times) {
      const t = tileAt(sb, ms);
      const im = await loadImage(t.url, true);
      if (!im) continue;
      // The last sheet can be shorter than the rest, so measure the real one.
      t.sw = im.naturalWidth;
      t.sh = im.naturalHeight;
      if ((t.col + 1) * t.w > t.sw || (t.row + 1) * t.h > t.sh || isDull(im, t)) continue;
      return t;
    }
    return null;
  }

  /* ---------------- painting ---------------- */

  function clear(img) {
    img.style.removeProperty("content");
    img.style.removeProperty("object-view-box");
    img.removeAttribute("data-ytdc-thumb");
  }

  function current(img, id) {
    const s = state.get(img);
    return !!s && s.id === id && s.src === img.src;
  }

  function paintStill(img, url) {
    img.style.setProperty("content", `url("${url}")`, "important");
    img.style.removeProperty("object-view-box");
    img.setAttribute("data-ytdc-thumb", "still");
  }

  function paintTile(img, t) {
    const pct = (v, whole) => `${((v / whole) * 100).toFixed(4)}%`;
    const top = pct(t.row * t.h, t.sh);
    const right = pct(t.sw - (t.col + 1) * t.w, t.sw);
    const bottom = pct(t.sh - (t.row + 1) * t.h, t.sh);
    const left = pct(t.col * t.w, t.sw);
    img.style.setProperty("object-view-box", `inset(${top} ${right} ${bottom} ${left})`, "important");
    img.style.setProperty("content", `url("${t.url}")`, "important");
    img.setAttribute("data-ytdc-thumb", "replayed");
  }

  async function handle(img) {
    const src = img.src;
    const prev = state.get(img);
    if (prev && prev.src === src && img.hasAttribute("data-ytdc-thumb")) return;
    const id = videoOf(src);
    if (prev && prev.id !== id) clear(img);
    state.set(img, { src, id });
    if (!id) {
      clear(img);
      img.setAttribute("data-ytdc-thumb", "skip");
      return;
    }
    const g = gen;
    if (mode === "replayed") {
      await cacheReady;
      if (g !== gen || !current(img, id)) return;
      const hit = cached(id);
      if (hit && hit.tile) {
        const im = await loadImage(hit.tile.url);
        if (g !== gen || !current(img, id)) return;
        if (im) { paintTile(img, hit.tile); return; }
        delete cache[id]; // signed address expired
      }
    }
    const url = await still(id);
    if (g !== gen || !current(img, id)) return;
    if (img.getAttribute("data-ytdc-thumb") !== "replayed") {
      if (url) paintStill(img, url);
      else img.setAttribute("data-ytdc-thumb", "original");
    }
    if (mode === "replayed" && !cached(id) && viewport) viewport.observe(img);
  }

  /* ---------------- most replayed lookup ---------------- */

  function cached(id) {
    const c = cache[id];
    if (!c || Date.now() - c.ts > (c.tile ? 7 : 1) * DAY) return null;
    return c;
  }

  function remember(id, tile) {
    cache[id] = { ts: Date.now(), tile };
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try {
        const stored = (await chrome.storage.local.get({ [CACHE_KEY]: {} }))[CACHE_KEY];
        const all = Object.entries({ ...stored, ...cache }).sort((a, b) => b[1].ts - a[1].ts).slice(0, CACHE_MAX);
        cache = Object.fromEntries(all);
        await chrome.storage.local.set({ [CACHE_KEY]: cache });
      } catch { /* extension was reloaded */ }
    }, 2000);
  }

  function request(img, id) {
    if (wanted.has(id)) {
      wanted.get(id).add(img);
      return;
    }
    wanted.set(id, new Set([img]));
    queue.push(id);
    pump();
  }

  function pump() {
    while (active < MAX_ACTIVE && queue.length) {
      if (Date.now() < blockedUntil) {
        queue.length = 0;
        wanted.clear();
        return;
      }
      active += 1;
      const id = queue.pop(); // newest first: what is on screen now
      lookup(id).catch(() => {}).finally(() => {
        wanted.delete(id);
        active -= 1;
        pump();
      });
    }
  }

  async function lookup(id) {
    const g = gen;
    const targets = wanted.get(id);
    if (![...targets].some((img) => img.isConnected && current(img, id))) return;
    const res = await fetch(`${location.origin}/watch?v=${id}`, { credentials: "omit" });
    const html = res.ok ? await res.text() : "";
    if (!html.includes("ytInitialData")) {
      blockedUntil = Date.now() + BACKOFF_MS; // YouTube is refusing; stay on stills for a while
      return;
    }
    const sb = parseStoryboard(html);
    const times = peaks(parseHeat(html), parseLabelled(html));
    const tile = sb && times.length ? await pickTile(sb, times) : null;
    remember(id, tile);
    if (!tile || g !== gen) return;
    targets.forEach((img) => { if (current(img, id)) paintTile(img, tile); });
  }

  /* ---------------- on / off ---------------- */

  function visit(node) {
    if (node.nodeType !== 1) return;
    if (node.matches(SEL)) handle(node);
    node.querySelectorAll(SEL).forEach(handle);
  }

  function onMutations(list) {
    for (const m of list) {
      if (m.type === "attributes") {
        if (m.target.matches(SEL)) handle(m.target);
        else if (state.has(m.target)) { state.delete(m.target); clear(m.target); }
      } else {
        m.addedNodes.forEach(visit);
      }
    }
  }

  function stop() {
    if (observer) observer.disconnect();
    if (viewport) viewport.disconnect();
    observer = null;
    viewport = null;
    queue.length = 0;
    document.querySelectorAll("img[data-ytdc-thumb]").forEach((img) => { state.delete(img); clear(img); });
  }

  function sync() {
    const next = Y.live.on ? Y.live.eff.thumbs : "original";
    if (next === mode) return;
    gen += 1;
    stop();
    mode = next;
    document.documentElement.classList.toggle("ytdc-thumbs", mode !== "original");
    if (mode === "original") return;
    if (mode === "replayed") {
      if (!cacheReady) {
        cacheReady = chrome.storage.local.get({ [CACHE_KEY]: {} })
          .then((r) => { cache = { ...r[CACHE_KEY], ...cache }; })
          .catch(() => {});
      }
      viewport = new IntersectionObserver((entries) => {
        entries.forEach((e) => {
          if (!e.isIntersecting) return;
          if (viewport) viewport.unobserve(e.target);
          const s = state.get(e.target);
          if (s && s.id && !cached(s.id)) request(e.target, s.id);
        });
      }, { rootMargin: "150px" });
    }
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
    visit(document.documentElement);
  }

  Y.live.onChange(sync);
  sync();
})();
