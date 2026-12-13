// Draws chosen moments of the replay and saves them as images, to look at before filming.
import { chromium } from "playwright"
const [page_, out, ...times] = process.argv.slice(2)
const browser = await chromium.launch({ channel: "chrome", args: ["--no-sandbox"] })
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
const errors = []
page.on("pageerror", (e) => errors.push(String(e)))
await page.goto("file://" + page_ + "?rec")
for (const t of times) {
  const url = await page.evaluate((t) => { window.draw(Number(t)); return document.getElementById("c").toDataURL("image/jpeg", 0.92) }, t)
  ;(await import("node:fs")).writeFileSync(`${out}-${t}.jpg`, Buffer.from(url.split(",")[1], "base64"))
}
console.log("duration", await page.evaluate(() => window.DURATION), "errors", errors)
await browser.close()
