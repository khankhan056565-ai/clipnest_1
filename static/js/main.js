const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const root = document.documentElement;

const themeIcon = () => { const u = $("#theme use"); if (u) u.setAttribute("href", root.dataset.theme === "dark" ? "#i-sun" : "#i-moon"); };
$("#theme").onclick = () => {
  const t = root.dataset.theme === "dark" ? "light" : "dark";
  root.dataset.theme = t;
  try { localStorage.theme = t; } catch (e) {}
  themeIcon();
};
themeIcon();
if ("serviceWorker" in navigator) addEventListener("load", () => navigator.serviceWorker.register("/sw.js").catch(() => {}));
$("#burger").onclick = e => {
  const open = $("#links").classList.toggle("open");
  e.currentTarget.setAttribute("aria-expanded", open);
};
$$("#links a").forEach(a => a.addEventListener("click", () => $("#links").classList.remove("open")));

function toast(text) {
  const t = document.createElement("div");
  t.className = "toast"; t.textContent = text;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), 4500);
}

if ($("#form")) {
  const OPTS = {
    video: [["best", "Best quality"], ["2160", "4K (2160p)"], ["1440", "1440p"], ["1080", "1080p"], ["720", "720p"], ["480", "480p"], ["360", "360p"]],
    audio: [["320", "MP3 320 kbps"], ["192", "MP3 192 kbps"], ["128", "MP3 128 kbps"], ["m4a", "M4A (best)"]]
  };
  const SITES = [[/youtu\.?be/, "YouTube"], [/tiktok/, "TikTok"], [/instagram/, "Instagram"], [/facebook|fb\.watch/, "Facebook"],
    [/twitter\.com|x\.com/, "X (Twitter)"], [/soundcloud/, "SoundCloud"], [/vimeo/, "Vimeo"], [/reddit|redd\.it/, "Reddit"],
    [/pinterest|pin\.it/, "Pinterest"], [/twitch/, "Twitch"]];
  const site = u => { try { const h = new URL(u).hostname.toLowerCase(); const m = SITES.find(([r]) => r.test(h)); return m && m[1]; } catch (e) { return null; } };
  let lastThumb = "", lastTitle = "";
  let mode = "both", timer = null, jobId = null, debounce = null, seq = 0;

  // POST helper: always resolves to an object, even if the server answers with an HTML error page
  const api = (p, body) => fetch(p, {method: "POST", headers: {"Content-Type": "application/json"},
    body: body ? JSON.stringify(body) : null})
    .then(async r => { try { return await r.json(); } catch (e) { return {error: `Server error (${r.status}). Try again.`}; } });
  const msg = (t, cls = "") => { $("#msg").textContent = t; $("#msg").className = cls; };
  const bar = p => { $("#fill").style.width = p + "%"; };
  const dur = s => s ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}` : "";
  const mb = n => n ? (n / 1048576).toFixed(1) + " MB" : "";
  const setQuality = () => {
    const list = OPTS[mode === "audio" ? "audio" : "video"];
    $("#quality").replaceChildren(...list.map(([v, l]) => new Option(l, v)));
  };
  setQuality();

  // Thumbnails from TikTok / YouTube / SoundCloud CDNs can refuse requests that carry our Referer header
  const thumb = $("#thumb");
  thumb.referrerPolicy = "no-referrer";
  thumb.onerror = () => thumb.removeAttribute("src");

  const num = n => n >= 1e6 ? (n / 1e6).toFixed(1) + "M views" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K views" : n ? n + " views" : "";
  const auto = $("#auto");
  try { auto.checked = localStorage.auto === "1"; } catch (e) {}
  auto.onchange = () => { try { localStorage.auto = auto.checked ? "1" : "0"; } catch (e) {} };
  function detect() {
    const u = $("#url").value.trim(), n = site(u), d = $("#det");
    d.hidden = !n; if (!n) return;
    d.textContent = ""; const i = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    i.setAttribute("class", "i"); i.innerHTML = '<use href="#i-check"/>'; d.append(i, ` ${n} link detected`);
    if (n === "SoundCloud" && mode === "both") $$(".chip")[2].click();
  }

  const hist = () => { try { return JSON.parse(localStorage.hist || "[]"); } catch (e) { return []; } };
  function renderHist() {
    const items = hist();
    $("#recent").hidden = !items.length;
    $("#hist").replaceChildren(...items.map(i => {
      const li = document.createElement("li"), b = document.createElement("b"), s = document.createElement("span");
      b.textContent = i.title; s.textContent = `${i.fmt} • ${i.when}`;
      li.append(b, s);
      if (i.url) { li.tabIndex = 0; li.title = "Load this link again"; li.classList.add("re");
        const go = () => { $("#url").value = i.url; scrollTo({top: 0, behavior: "smooth"}); preview(); };
        li.onclick = go; li.onkeydown = e => { if (e.key === "Enter") go(); }; }
      return li;
    }));
  }
  function addHist(title, fmt, url) {
    const when = new Date().toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"});
    try { localStorage.hist = JSON.stringify([{title, fmt, when, url}, ...hist().filter(h => h.url !== url)].slice(0, 8)); } catch (e) {}
    renderHist();
  }
  $("#clear").onclick = () => { try { localStorage.removeItem("hist"); } catch (e) {} renderHist(); };
  renderHist();

  $$(".chip").forEach(c => c.onclick = () => {
    mode = c.dataset.m;
    $$(".chip").forEach(x => x.setAttribute("aria-pressed", x === c));
    setQuality();
  });

  async function preview() {
    const url = $("#url").value.trim();
    if (!/^https?:\/\//i.test(url)) return;
    const my = ++seq;  // ignore answers that arrive after a newer lookup started
    $("#res").hidden = false; thumb.removeAttribute("src"); $("#ptitle").textContent = "Looking up video…";
    $("#pmeta").textContent = ""; msg("");
    try {
      const d = await api("/api/info", {url});
      if (my !== seq) return;
      if (d.error) { $("#res").hidden = true; return toast(d.error); }
      if (d.thumbnail) { thumb.src = d.thumbnail; $("#thumbdl").href = d.thumbnail; $("#thumbdl").hidden = false; } else $("#thumbdl").hidden = true;
      lastThumb = d.thumbnail || ""; lastTitle = d.title || "";
      $("#ptitle").textContent = d.title || "Untitled";
      $("#pmeta").textContent = [d.uploader, dur(d.duration), num(d.views), d.heights && d.heights[0] ? d.heights[0] + "p max" : ""].filter(Boolean).join(" • ");
      if (auto.checked && !$("#go").disabled) $("#form").requestSubmit();
    } catch (e) { if (my === seq) { $("#res").hidden = true; toast("Could not reach the server. Try again."); } }
  }
  $("#url").addEventListener("input", () => { detect(); clearTimeout(debounce); debounce = setTimeout(preview, 700); });
  $("#paste").onclick = async () => {
    try { $("#url").value = await navigator.clipboard.readText(); detect(); preview(); }
    catch (e) { toast("Clipboard blocked. Paste the link manually."); $("#url").focus(); }
  };
  addEventListener("dragover", e => e.preventDefault());
  addEventListener("drop", e => {
    e.preventDefault();
    const t = (e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain")).trim();
    if (t) { $("#url").value = t; detect(); preview(); }
  });

  const finish = () => { clearInterval(timer); $("#go").disabled = false; $("#cancel").hidden = true; };
  $("#form").onsubmit = async e => {
    e.preventDefault();
    const url = $("#url").value.trim();
    if (!/^https?:\/\//i.test(url)) return toast("Paste a full video link first.");
    clearInterval(timer); seq++;  // stop any older polling / pending preview
    $("#go").disabled = true; $("#dl").hidden = true; $("#res").hidden = false; bar(0); msg("Starting…");
    if (!$("#ptitle").textContent || $("#ptitle").textContent === "Looking up video…") $("#ptitle").textContent = "Your video";
    let d;
    try { d = await api("/api/download", {url, mode, quality: $("#quality").value}); }
    catch (err) { finish(); return msg("Could not reach the server. Try again.", "err"); }
    if (d.error) { finish(); return msg(d.error, "err"); }
    jobId = d.job_id; $("#cancel").hidden = false;
    timer = setInterval(async () => {
      try {
        const r = await fetch("/api/status/" + jobId);
        if (r.status === 404) { finish(); bar(0); return msg("This download expired. Please start again.", "err"); }
        const j = await r.json();
        bar(j.progress || 0);
        msg(j.status === "processing" ? (j.detail || "Converting…") : `Downloading… ${j.progress || 0}% ${j.detail || ""}`);
        if (j.status === "done") {
          finish(); bar(100);
          msg(`Ready – ${mb(j.size)}`, "good");
          $("#dl").href = "/api/file/" + jobId; $("#dl").hidden = false;
          addHist(j.title, (j.ext || (mode === "audio" ? "mp3" : "mp4")).toUpperCase(), url); toast("Your file is ready.");
        } else if (j.status === "error") { finish(); bar(0); msg(j.error, "err"); }
      } catch (err) { finish(); msg("Connection lost. Try again.", "err"); }
    }, 900);
  };
  $("#cancel").onclick = () => { if (jobId) fetch("/api/cancel/" + jobId, {method: "POST"}); toast("Cancelling…"); };
  $("#share").onclick = async () => {
    const data = {title: document.title, url: location.origin};
    try { navigator.share ? await navigator.share(data) : (await navigator.clipboard.writeText(data.url), toast("Site link copied.")); }
    catch (e) {}
  };
  $("#copytitle").onclick = async () => {
    const t = lastTitle || $("#ptitle").textContent;
    try { await navigator.clipboard.writeText(t); toast("Title copied."); } catch (e) { toast("Could not copy."); }
  };
  addEventListener("keydown", e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (e.key === "/" && !typing) { e.preventDefault(); $("#url").focus(); }
    if (e.key === "Escape" && !$("#cancel").hidden) $("#cancel").click();
  });
  // open from a shared link: /?url=...
  const q = new URLSearchParams(location.search).get("url");
  if (q) { $("#url").value = q; detect(); preview(); }
}
