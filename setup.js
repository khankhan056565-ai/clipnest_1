// Downloads the yt-dlp binary into ./bin (run: npm run setup)
"use strict";
const fs = require("fs"), path = require("path"), https = require("https");
const win = process.platform === "win32", mac = process.platform === "darwin";
const file = win ? "yt-dlp.exe" : mac ? "yt-dlp_macos" : "yt-dlp";
const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${file}`;
const dir = path.join(__dirname, "bin"), out = path.join(dir, win ? "yt-dlp.exe" : "yt-dlp");
fs.mkdirSync(dir, { recursive: true });
function get(u, n = 0) {
  if (n > 6) return console.error("Too many redirects");
  https.get(u, { headers: { "User-Agent": "clipnest-setup" } }, r => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); return get(r.headers.location, n + 1); }
    if (r.statusCode !== 200) return console.error("Download failed: HTTP " + r.statusCode);
    const w = fs.createWriteStream(out, { mode: 0o755 });
    r.pipe(w);
    w.on("finish", () => { w.close(); try { fs.chmodSync(out, 0o755); } catch (e) {} console.log("yt-dlp installed at", out); });
  }).on("error", e => console.error("Download error:", e.message));
}
get(url);
