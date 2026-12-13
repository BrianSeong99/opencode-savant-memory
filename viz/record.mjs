// Films the replay page frame by frame and pipes the frames straight into ffmpeg.
//   node viz/record.mjs <page.html> <out.mp4>
import { chromium } from "playwright"
import { spawn } from "node:child_process"
import { renameSync } from "node:fs"
const [page_, out] = process.argv.slice(2)
const FPS = 30
const browser = await chromium.launch({ channel: "chrome", args: ["--no-sandbox"] })
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
await page.goto("file://" + page_ + "?rec")
const duration = await page.evaluate(() => window.DURATION)
const tmp = out.replace(/\.mp4$/, ".part.mp4")
const ffmpeg = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(FPS), "-c:v", "mjpeg", "-i", "-", "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", tmp], { stdio: ["pipe", "inherit", "inherit"] })
const frames = Math.round(duration * FPS)
for (let i = 0; i < frames; i++) {
  const url = await page.evaluate((t) => { window.draw(t); return document.getElementById("c").toDataURL("image/jpeg", 0.92) }, i / FPS)
  if (!ffmpeg.stdin.write(Buffer.from(url.split(",")[1], "base64"))) await new Promise((r) => ffmpeg.stdin.once("drain", r))
}
ffmpeg.stdin.end()
const code = await new Promise((r) => ffmpeg.on("close", r))
await browser.close()
if (code !== 0) { console.error("ffmpeg failed", code); process.exit(1) }
renameSync(tmp, out)
console.log("wrote", out, frames, "frames,", duration, "s")
