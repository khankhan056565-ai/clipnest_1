"use strict";
const express = require("express");
const compression = require("compression");
const PLATFORMS = require("./platforms");
const GUIDES = require("./guides");
const nunjucks = require("nunjucks");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---------- config ----------
const PORT = +process.env.PORT || 3000;
const SITE = process.env.SITE_NAME || "ClipNest";
const SITE_URL = (process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const TMP = path.join(__dirname, "tmp");
const TTL = 30 * 60 * 1000;
const MAX_JOBS = +process.env.MAX_JOBS || 3;
const MAX_SIZE = process.env.MAX_FILESIZE || "500M";
// Google AdSense publisher ID (set ADSENSE_CLIENT="" to turn ads off)
const ADSENSE_CLIENT = process.env.ADSENSE_CLIENT !== undefined ? process.env.ADSENSE_CLIENT : "ca-pub-7186088763007031";
const ADSENSE_TAG = ADSENSE_CLIENT
  ? `<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${ADSENSE_CLIENT}"\n     crossorigin="anonymous"></script>\n`
  : "";

function findYtdlp() {
  if (process.env.YTDLP_PATH) return process.env.YTDLP_PATH;
  const local = path.join(__dirname, "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  return fs.existsSync(local) ? local : "yt-dlp";
}
function findFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try { return require("ffmpeg-static") || null; } catch (e) { return null; }
}
const YTDLP = findYtdlp();
const FFMPEG = findFfmpeg();

// ---------- helpers ----------
function baseArgs() {
  const a = ["--no-warnings", "--no-playlist", "--socket-timeout", "30",
    "--js-runtimes", `node:${process.execPath}`];   // YouTube needs a JS runtime; we are already running Node
  if (FFMPEG) a.push("--ffmpeg-location", FFMPEG);
  if (process.env.COOKIES_FILE) a.push("--cookies", process.env.COOKIES_FILE);
  if (process.env.PROXY_URL) a.push("--proxy", process.env.PROXY_URL);
  if (process.env.YTDLP_REMOTE_COMPONENTS) a.push("--remote-components", process.env.YTDLP_REMOTE_COMPONENTS);
  return a;
}

function formatArgs(mode, q) {
  if (mode === "audio") {
    if (q === "m4a") return ["-f", "bestaudio[ext=m4a]/bestaudio/best", "-x", "--audio-format", "m4a"];
    const k = ["320", "192", "128"].includes(q) ? q : "192";
    return ["-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", k + "K"];
  }
  const h = ["2160", "1440", "1080", "720", "480", "360"].includes(q) ? q : null;
  const f = h ? `[height<=${h}]` : "";
  const sort = ["-S", "vcodec:h264,res,acodec:aac"];
  if (mode === "video") return ["-f", `bv*${f}/b${f}`, ...sort];
  return ["-f", `bv*${f}+ba/b${f}`, ...sort, "--merge-output-format", "mp4"];
}

function friendly(text) {
  const t = String(text || "");
  if (t.includes("YTDLP_MISSING")) return "yt-dlp is not installed on the server. Run: npm run setup";
  if (/Sign in to confirm|not a bot/i.test(t)) return "This site is blocking the server. Set COOKIES_FILE or PROXY_URL.";
  if (/Unsupported URL/i.test(t)) return "That link is not supported.";
  if (/ffmpeg|ffprobe/i.test(t) && /not found|not installed|No such file/i.test(t)) return "FFmpeg is not installed.";
  if (/Private video|login required|members-only|Sign in/i.test(t)) return "This video is private or needs a login.";
  if (/Video unavailable|has been removed|not available/i.test(t)) return "This video is unavailable.";
  if (/Timed out/i.test(t)) return "The site took too long to answer. Try again.";
  if (/Requested format is not available|Only images are available/i.test(t))
    return "No downloadable format found. Update yt-dlp (npm run setup).";
  const line = t.split("\n").reverse().find(l => /ERROR/.test(l));
  return line ? line.replace(/^.*?ERROR:\s*(\[[^\]]+\]\s*)?/, "").slice(0, 200) : "Could not process that link.";
}

function okUrl(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return false;
    const h = x.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
    if (/^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
    if (h === "[::1]" || /^\[(fc|fd|fe80)/.test(h)) return false;
    return true;
  } catch (e) { return false; }
}

const hits = new Map();
function limited(key, max, winMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < winMs);
  arr.push(now); hits.set(key, arr);
  return arr.length > max;
}

function run(args, timeout) {
  return new Promise((resolve, reject) => {
    const p = spawn(YTDLP, args, { windowsHide: true });
    let out = "", err = "";
    const t = setTimeout(() => { p.kill(); reject(new Error("Timed out")); }, timeout);
    p.stdout.on("data", d => out += d);
    p.stderr.on("data", d => err += d);
    p.on("error", e => { clearTimeout(t); reject(new Error(e.code === "ENOENT" ? "YTDLP_MISSING" : e.message)); });
    p.on("close", c => { clearTimeout(t); c === 0 ? resolve(out) : reject(new Error(err || "failed")); });
  });
}

// ---------- app ----------
const app = express();
const env = nunjucks.configure(path.join(__dirname, "views"), { autoescape: true, express: app });
env.addGlobal("ic", n => new nunjucks.runtime.SafeString(`<svg class="i" aria-hidden="true"><use href="#i-${n}"/></svg>`));
env.addFilter("tojson", v => new nunjucks.runtime.SafeString(JSON.stringify(v).replace(/</g, "\\u003c")));

// inject the AdSense script into the <head> of every rendered page
if (ADSENSE_TAG) app.use((req, res, next) => {
  const render = res.render.bind(res);
  res.render = (view, options, cb) => {
    if (typeof options === "function") { cb = options; options = {}; }
    render(view, options, (err, html) => {
      if (err) return cb ? cb(err) : next(err);
      html = html.replace("</head>", ADSENSE_TAG + "</head>");
      return cb ? cb(null, html) : res.send(html);
    });
  };
  next();
});

app.disable("x-powered-by");
if (process.env.TRUST_PROXY) app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "strict-origin-when-cross-origin", "Permissions-Policy": "camera=(), microphone=(), geolocation=()" });
  // one canonical URL per page: strip trailing slash (except home)
  if (req.method === "GET" && req.path.length > 1 && req.path.endsWith("/")) {
    const q = req.url.slice(req.path.length);
    return res.redirect(301, req.path.replace(/\/+$/, "") + q);
  }
  next();
});
app.use(compression());
app.use("/api", (req, res, next) => { res.set("X-Robots-Tag", "noindex"); res.set("Cache-Control", "no-store"); next(); });
app.use(express.json({ limit: "20kb" }));
app.use(express.urlencoded({ extended: false, limit: "20kb" }));
app.use("/static", express.static(path.join(__dirname, "static"), { maxAge: "7d" }));
app.get("/sw.js", (req, res) => res.type("application/javascript").set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "static", "js", "sw.js")));
app.get("/favicon.ico", (req, res) => res.redirect(301, "/static/img/icon-192.png"));
app.get("/apple-touch-icon.png", (req, res) => res.sendFile(path.join(__dirname, "static", "img", "apple-touch-icon.png")));

const DEFAULT_DESC = "Save videos you own or have permission to download as MP4 or MP3. Fast, free, no sign-up, no watermark.";
const ctx = (req, title, desc, extra = {}) => {
  const how = extra.platform ? { "@type": "HowTo", name: `How to use the ${extra.platform.name} downloader`,
    step: extra.platform.steps.map((s, i) => ({ "@type": "HowToStep", position: i + 1, name: s.t, text: s.d })) } : null;
  const url = SITE_URL + req.path;
  const crumbs = [{ "@type": "ListItem", position: 1, name: "Home", item: SITE_URL + "/" }];
  if (req.path !== "/") crumbs.push({ "@type": "ListItem", position: 2, name: extra.crumb || extra.title || SITE, item: url });
  const name = extra.platform ? `${SITE} ${extra.platform.name} Downloader` : SITE;
  return {
    site: SITE, canonical: url, platforms: PLATFORMS,
    pageTitle: title || `${SITE} – Free Online Video Downloader (MP4 & MP3)`,
    pageDesc: desc || DEFAULT_DESC,
    robots: "index,follow,max-image-preview:large",
    ogImage: SITE_URL + "/static/img/og.png", siteUrl: SITE_URL, guides: GUIDES, year: new Date().getFullYear(),
    ld: { "@context": "https://schema.org", "@graph": [
      { "@type": "WebSite", "@id": SITE_URL + "/#site", name: SITE, url: SITE_URL + "/", inLanguage: "en" },
      { "@type": "Organization", "@id": SITE_URL + "/#org", name: SITE, url: SITE_URL + "/", logo: SITE_URL + "/static/img/og.png" },
      { "@type": "WebApplication", name, url, applicationCategory: "MultimediaApplication", operatingSystem: "Any",
        browserRequirements: "Requires JavaScript", isAccessibleForFree: true, offers: { "@type": "Offer", price: "0", priceCurrency: "USD" } },
      { "@type": "WebPage", "@id": url + "#page", url, name: title || `${SITE} – Free Online Video Downloader`, isPartOf: { "@id": SITE_URL + "/#site" }, inLanguage: "en" },
      { "@type": "BreadcrumbList", itemListElement: crumbs },
      ...(how ? [how] : [])
    ] },
    ...extra
  };
};
const faqLd = list => ({ "@context": "https://schema.org", "@type": "FAQPage",
  mainEntity: list.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })) });

// ---------- pages ----------
const BUILT = new Date().toISOString().slice(0, 10);
const FAQS = [
  ["Is it free?", "Yes. There is no account, no watermark and no limit on how many times you use it."],
  ["Which sites work?", "Most popular video and audio sites are supported, including YouTube, TikTok, SoundCloud, Instagram, Facebook, X and Vimeo. Platforms change often, so a site can occasionally stop working until the downloader engine is updated."],
  ["Is it legal to download videos?", "Only download videos you own, that are licensed for reuse, or that you have permission to save. You are responsible for how you use the files."],
  ["How long are files kept?", "Files are deleted from the server 30 minutes after they are created."],
  ["Why does a download fail?", "The video may be private, region-locked or removed, or the site may be blocking the server. Try another link or try again later."],
  ["Do you track me?", "We do not require an account and we do not track your downloads. The site shows ads through Google AdSense, which may use cookies to serve and measure ads. Your recent list is stored only in your own browser and you can clear it at any time."]
];
app.get("/", (req, res) => res.render("index.html", ctx(req, null, null, {
  h1: "Free online video downloader", faqs: FAQS, faq_ld: faqLd(FAQS),
  lead: "Paste a link and get MP4 or MP3 straight to your device. Works with YouTube, TikTok, SoundCloud, Instagram, Facebook and more. No account, no watermark."
})));
for (const p of PLATFORMS) {
  const faqs = [...p.faqs, ...FAQS.slice(0, 2)];
  app.get("/" + p.slug, (req, res) => res.render("index.html", ctx(req, `${p.title} | ${SITE}`, p.desc,
    { platform: p, crumb: p.name + " downloader", h1: p.h1, lead: p.lead, faqs, faq_ld: faqLd(faqs) })));
}

app.get("/guides", (req, res) => res.render("guides.html", ctx(req, `Video Download Guides & Tips | ${SITE}`,
  "Simple guides on MP4 vs MP3, choosing video quality and downloading videos legally.", { title: "Guides", crumb: "Guides" })));
for (const g of GUIDES) {
  app.get("/guides/" + g.slug, (req, res) => {
    const c = ctx(req, `${g.title} | ${SITE}`, g.desc, { g, crumb: g.title, title: g.title });
    c.ld["@graph"].push({ "@type": "Article", headline: g.title, description: g.desc, datePublished: g.date, dateModified: BUILT,
      mainEntityOfPage: SITE_URL + req.path, author: { "@id": SITE_URL + "/#org" }, publisher: { "@id": SITE_URL + "/#org" }, image: SITE_URL + "/static/img/og.png" });
    c.crumbs2 = true;
    res.render("guide.html", c);
  });
}

const PAGES = {
  about: ["About", `About ${SITE}.`, `<p>${SITE} is a small, fast tool for saving videos and audio you have the right to keep, as MP4 or MP3, with no account and no watermark.</p><p>We do not host or index any content. You provide a link, we fetch the file for you, and it is deleted after 30 minutes.</p>`],
  privacy: ["Privacy policy", `How ${SITE} handles your data.`, `<p>We do not require an account. We show ads through Google AdSense. Google and its partners may use cookies or similar technologies to serve and measure ads, including personalised ads based on your visits to this and other sites. You can manage ad personalisation in <a href="https://adssettings.google.com" rel="noopener">Google Ad Settings</a> or read more in the <a href="https://policies.google.com/technologies/ads" rel="noopener">Google advertising policies</a>.</p><p>Links you submit are used only to prepare your file. Files are deleted automatically after 30 minutes. Your recent-downloads list and theme choice are stored in your own browser (localStorage) and never sent to us.</p><p>Messages sent through the contact form are stored so we can reply to you.</p>`],
  terms: ["Terms of use", `Terms for using ${SITE}.`, `<p>Use this service only for content you own, that is licensed for reuse, or that you have permission to download. You are solely responsible for complying with copyright law and the terms of the sites you use.</p><p>The service is provided as is, without warranty. We may limit or block abusive use, and we will remove content on valid request.</p>`]
};
for (const [slug, [title, desc, body]] of Object.entries(PAGES))
  app.get("/" + slug, (req, res) => res.render("page.html", ctx(req, `${title} – ${SITE}`, desc, { title, body })));

app.route("/contact")
  .get((req, res) => res.render("contact.html", ctx(req, `Contact – ${SITE}`, `Send a question, bug report or feedback to the ${SITE} team.`, { status: "" })))
  .post((req, res) => {
    const b = req.body || {};
    const render = status => res.render("contact.html", ctx(req, `Contact – ${SITE}`, "Contact", { status }));
    if (b.website) return render("ok");  // honeypot: pretend success
    if (limited("c" + req.ip, 5, 3600e3)) return render("limited");
    const name = String(b.name || "").trim(), email = String(b.email || "").trim(), message = String(b.message || "").trim();
    if (!name || name.length > 80 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 120 || message.length < 10 || message.length > 2000) return render("invalid");
    const row = JSON.stringify({ time: new Date().toISOString(), name, email, message }) + "\n";
    fs.appendFile(path.join(__dirname, "messages.jsonl"), row, e => render(e ? "invalid" : "ok"));
  });

app.get("/icon.svg", (req, res) => res.type("image/svg+xml").send(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0b3d3e"/><g fill="none" stroke="#46e0b0" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><path d="M32 14v26M21 30l11 11 11-11M16 50h32"/></g></svg>`));
app.get("/manifest.webmanifest", (req, res) => res.type("application/manifest+json").json({
  name: SITE, short_name: SITE, start_url: "/", display: "standalone", background_color: "#0b3d3e", theme_color: "#0b3d3e",
  description: DEFAULT_DESC, categories: ["utilities", "multimedia"], lang: "en",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/static/img/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
    { src: "/static/img/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" }]
}));
app.get("/ads.txt", (req, res) => ADSENSE_CLIENT
  ? res.type("text/plain").send(`google.com, ${ADSENSE_CLIENT.replace("ca-", "")}, DIRECT, f08c47fec0942fa0\n`)
  : res.status(404).end());
app.get("/robots.txt", (req, res) => res.type("text/plain").send(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /tmp/\n\nSitemap: ${SITE_URL}/sitemap.xml\n`));
app.get("/sitemap.xml", (req, res) => {
  const list = [["", "1.0"], ...PLATFORMS.map(p => [p.slug, "0.9"]), ["guides", "0.7"], ...GUIDES.map(g => ["guides/" + g.slug, "0.6"]), ["about", "0.4"], ["contact", "0.4"], ["privacy", "0.3"], ["terms", "0.3"]];
  res.type("application/xml").send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    list.map(([p, pr]) => `<url><loc>${SITE_URL}/${p}</loc><lastmod>${BUILT}</lastmod><changefreq>${p === "" ? "daily" : "weekly"}</changefreq><priority>${pr}</priority></url>`).join("\n") + `\n</urlset>`);
});

// ---------- API ----------
app.post("/api/info", async (req, res) => {
  const url = String(req.body?.url || "").trim();
  if (!okUrl(url)) return res.json({ error: "Paste a valid video link." });
  if (limited("i" + req.ip, 30, 60e3)) return res.status(429).json({ error: "Too many requests. Slow down." });
  try {
    const d = JSON.parse(await run([...baseArgs(), "-J", url], 45000));
    res.json({ title: d.title, thumbnail: d.thumbnail, uploader: d.uploader || d.channel, duration: d.duration,
      views: d.view_count, site: d.extractor_key || d.extractor, heights: [...new Set((d.formats || []).map(f => f.height).filter(Boolean))].sort((a, b) => b - a).slice(0, 8) });
  } catch (e) { res.json({ error: friendly(e.message) }); }
});

const jobs = new Map();

app.post("/api/download", (req, res) => {
  const { mode, quality } = req.body || {};
  const url = String(req.body?.url || "").trim();
  if (!okUrl(url)) return res.json({ error: "Paste a valid video link." });
  if (limited("d" + req.ip, 10, 60e3)) return res.json({ error: "Too many downloads. Wait a minute." });
  const active = [...jobs.values()].filter(j => j.status === "downloading" || j.status === "processing").length;
  if (active >= MAX_JOBS) return res.json({ error: "The server is busy. Try again shortly." });

  const id = crypto.randomBytes(8).toString("hex");
  const dir = path.join(TMP, id);
  fs.mkdirSync(dir, { recursive: true });
  const args = [...baseArgs(), "--newline", "--windows-filenames", "--trim-filenames", "120", "--max-filesize", MAX_SIZE,
    "--progress-template", "download:PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
    "-o", path.join(dir, "%(title).120s.%(ext)s"), ...formatArgs(mode, String(quality)), url];

  const job = { status: "downloading", progress: 0, detail: "", dir, created: Date.now(), tooBig: false };
  jobs.set(id, job);
  const p = spawn(YTDLP, args, { windowsHide: true });
  job.proc = p;
  let err = "", buf = "";

  const onLine = line => {
    if (line.startsWith("PROG|")) {
      const [, d, t, te, sp, eta] = line.split("|");
      const total = +t || +te, got = +d;
      if (total > 0 && got >= 0) job.progress = Math.min(99, Math.floor(got / total * 100));
      const s = +sp;
      job.detail = [s > 0 ? (s / 1048576).toFixed(1) + " MB/s" : "", +eta >= 0 && eta !== "NA" ? eta + "s left" : ""].filter(Boolean).join(" • ");
    } else if (/^\[(Merger|ExtractAudio|VideoRemuxer|VideoConvertor|FFmpeg)/.test(line)) {
      job.status = "processing"; job.detail = "Converting…";
    } else if (/larger than max-filesize/i.test(line)) job.tooBig = true;
  };
  p.stdout.on("data", d => { buf += d; const l = buf.split(/\r?\n/); buf = l.pop(); l.forEach(onLine); });
  p.stderr.on("data", d => { err = (err + d).slice(-4000); });
  p.on("error", e => { job.status = "error"; job.error = friendly(e.code === "ENOENT" ? "YTDLP_MISSING" : e.message); });
  p.on("close", code => {
    if (job.status === "error") return;  // cancelled or failed to start
    const files = fs.readdirSync(dir).filter(f => !/\.(part|ytdl|temp)$/i.test(f))
      .map(f => ({ f, s: fs.statSync(path.join(dir, f)).size })).sort((a, b) => b.s - a.s);
    if (code !== 0 || !files.length) {
      job.status = "error";
      job.error = job.tooBig ? `That file is larger than ${MAX_SIZE}B.` : friendly(err);
      return;
    }
    const f = files[0].f, ext = path.extname(f);
    Object.assign(job, { status: "done", progress: 100, detail: "", file: path.join(dir, f), ext: ext.slice(1), title: path.basename(f, ext), size: files[0].s });
  });
  res.json({ job_id: id });
});

app.get("/api/status/:id", (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: "expired" });
  const { status, progress, detail, title, ext, size, error } = j;
  res.json({ status, progress, detail, title, ext, size, error });
});

app.get("/api/file/:id", (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j || j.status !== "done" || !fs.existsSync(j.file)) return res.status(404).send("This file has expired.");
  res.download(j.file, path.basename(j.file));
});

app.post("/api/cancel/:id", (req, res) => {
  const j = jobs.get(req.params.id);
  if (j && (j.status === "downloading" || j.status === "processing")) {
    j.status = "error"; j.error = "Cancelled.";
    try { j.proc.kill(); } catch (e) {}
  }
  res.json({ ok: true });
});

app.use((req, res) => res.status(404).render("page.html", ctx(req, `Page not found – ${SITE}`, "Page not found.",
  { title: "Page not found", body: '<p>That page does not exist. <a href="/">Go to the downloader</a>.</p>', robots: "noindex,follow" })));

// ---------- cleanup ----------
function dropJob(id, j) {
  try { j.proc && j.proc.kill(); } catch (e) {}
  fs.rm(j.dir, { recursive: true, force: true }, () => {});
  jobs.delete(id);
}
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of jobs) if (now - j.created > TTL) dropJob(id, j);
  if (hits.size > 5000) hits.clear();
}, 60e3).unref();

// ---------- start / check ----------
async function check() {
  console.log("Node     :", process.version);
  const v = spawnSync(YTDLP, ["--version"]);
  console.log("yt-dlp   :", v.error ? "NOT FOUND (run: npm run setup)" : v.stdout.toString().trim(), `(${YTDLP})`);
  const f = spawnSync(FFMPEG || "ffmpeg", ["-version"]);
  console.log("FFmpeg   :", f.error ? "NOT FOUND (npm install, or set FFMPEG_PATH)" : f.stdout.toString().split("\n")[0]);
  const i = process.argv.indexOf("--check");
  const url = process.argv[i + 1];
  if (url && !url.startsWith("--")) {
    try { const d = JSON.parse(await run([...baseArgs(), "-J", url], 60000)); console.log("Link OK  :", d.title); }
    catch (e) { console.log("Link ERROR:\n" + e.message); }
  }
}

if (process.argv.includes("--check")) check();
else {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });
  app.listen(PORT, () => console.log(`${SITE} running at http://localhost:${PORT}`));
}
