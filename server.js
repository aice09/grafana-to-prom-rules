// Serves the built UI from ./dist and proxies one call to Grafana (browsers can't call it directly: CORS).
// Credentials only pass through in the request body; they are never logged or stored.
import { createReadStream, existsSync, statSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import path from "node:path"

const PORT = Number(process.env.PORT ?? 8080)
const DIST = path.resolve(import.meta.dirname, "dist")
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" }
const MAX_BODY = 64 * 1024
const MAX_UPSTREAM = 32 * 1024 * 1024

function grafanaGet(base, apiPath, { token, username, password, orgId, insecure }) {
  const url = new URL(base.pathname.replace(/\/+$/, "") + apiPath, base)
  const headers = { Accept: "application/json" }
  if (token) headers.Authorization = `Bearer ${token}`
  else if (username) headers.Authorization = `Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}`
  if (orgId) headers["X-Grafana-Org-Id"] = String(orgId)
  const lib = url.protocol === "https:" ? https : http
  return new Promise((resolve, reject) => {
    const req = lib.get(url, { headers, timeout: 15000, rejectUnauthorized: !insecure }, (res) => {
      let size = 0
      const chunks = []
      res.on("data", (c) => {
        size += c.length
        if (size > MAX_UPSTREAM) req.destroy(new Error("Grafana response too large"))
        else chunks.push(c)
      })
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString()
        if (res.statusCode !== 200) return reject(new Error(`Grafana ${apiPath} returned ${res.statusCode}: ${text.slice(0, 200)}`))
        try { resolve(JSON.parse(text)) } catch { reject(new Error(`Grafana ${apiPath} did not return JSON`)) }
      })
    })
    req.on("timeout", () => req.destroy(new Error("Grafana request timed out")))
    req.on("error", reject)
  })
}

async function handleRules(req, res) {
  let raw = ""
  for await (const c of req) {
    raw += c
    if (raw.length > MAX_BODY) return send(res, 413, { error: "request too large" })
  }
  let body, base
  try {
    body = JSON.parse(raw)
    base = new URL(body.url)
    if (!["http:", "https:"].includes(base.protocol)) throw new Error()
  } catch {
    return send(res, 400, { error: "a valid http(s) Grafana URL is required" })
  }
  try {
    const rules = await grafanaGet(base, "/api/v1/provisioning/alert-rules", body)
    // Datasource types let the converter reject non-PromQL queries; the token may lack this permission.
    const datasources = {}
    try {
      for (const d of await grafanaGet(base, "/api/datasources", body)) datasources[d.uid] = d.type
    } catch { /* best effort: converter then warns "datasource unknown" */ }
    send(res, 200, { rules, datasources })
  } catch (e) {
    send(res, 502, { error: e.message })
  }
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(obj))
}

function serveStatic(req, res) {
  let file
  try { file = path.join(DIST, decodeURIComponent(new URL(req.url, "http://x").pathname)) } catch { file = DIST }
  if (!file.startsWith(DIST + path.sep) || !existsSync(file) || statSync(file).isDirectory()) file = path.join(DIST, "index.html")
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Cache-Control": file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
  })
  createReadStream(file).pipe(res)
}

http
  .createServer((req, res) => {
    if (req.url === "/healthz") return res.end("ok")
    if (req.url === "/api/rules" && req.method === "POST") return void handleRules(req, res)
    if (req.method === "GET") return serveStatic(req, res)
    send(res, 405, { error: "method not allowed" })
  })
  .listen(PORT, () => console.log(`listening on :${PORT}`))
