// Serves the built UI from ./dist and proxies one call to Grafana (browsers can't call it directly: CORS).
// Optional: an admin login gating the whole API, and (admin only) committing generated YAML to GitHub.
// Credentials only pass through in request bodies or come from env; they are never logged or stored.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import path from "node:path"

const DIST = path.resolve(import.meta.dirname, "dist")
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" }
const MAX_BODY = 512 * 1024
const MAX_UPSTREAM = 32 * 1024 * 1024
const SESSION_TTL = 12 * 3600 * 1000
const COOKIE = "g2p_session"
const on = (v) => ["1", "true", "yes"].includes(String(v ?? "").toLowerCase())

export function loadConfig(env = process.env) {
  const admin = on(env.ADMIN_ENABLED) ? { username: env.ADMIN_USERNAME || "admin", password: env.ADMIN_PASSWORD ?? "" } : null
  if (admin && !admin.password) throw new Error("ADMIN_ENABLED needs ADMIN_PASSWORD")
  let github = null
  if (on(env.GITHUB_ENABLED)) {
    if (!admin) throw new Error("GITHUB_ENABLED needs ADMIN_ENABLED")
    if (!/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPO ?? "")) throw new Error("GITHUB_REPO must be owner/name")
    if (!env.GITHUB_TOKEN) throw new Error("GITHUB_ENABLED needs GITHUB_TOKEN")
    github = {
      repo: env.GITHUB_REPO,
      branch: env.GITHUB_BRANCH || "main",
      dir: (env.GITHUB_PATH ?? "rules").replace(/^\/+|\/+$/g, ""),
      api: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""),
      token: env.GITHUB_TOKEN,
    }
  }
  let githubLogin = null
  if (on(env.GITHUB_LOGIN_ENABLED)) {
    if (!admin) throw new Error("GITHUB_LOGIN_ENABLED needs ADMIN_ENABLED")
    if (!env.GITHUB_LOGIN_CLIENT_ID || !env.GITHUB_LOGIN_CLIENT_SECRET) throw new Error("GITHUB_LOGIN_ENABLED needs GITHUB_LOGIN_CLIENT_ID and GITHUB_LOGIN_CLIENT_SECRET")
    const allowed = (env.GITHUB_LOGIN_ALLOWED_USERS ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean)
    if (!allowed.length) throw new Error("GITHUB_LOGIN_ENABLED needs GITHUB_LOGIN_ALLOWED_USERS")
    let publicUrl
    try { publicUrl = new URL(env.PUBLIC_URL) } catch { throw new Error("GITHUB_LOGIN_ENABLED needs PUBLIC_URL, e.g. https://g2p.example.com") }
    githubLogin = {
      clientId: env.GITHUB_LOGIN_CLIENT_ID,
      clientSecret: env.GITHUB_LOGIN_CLIENT_SECRET,
      allowed,
      redirectUri: new URL("/api/auth/github/callback", publicUrl).href,
      web: (env.GITHUB_URL || "https://github.com").replace(/\/+$/, ""),
      api: (env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, ""),
    }
  }
  // Session key derives from the password: stateless across replicas, and a password change logs everyone out.
  const key = admin && createHash("sha256").update(`g2p-session:${admin.username}:${admin.password}`).digest()
  const tls = env.TLS_CERT_FILE || env.TLS_KEY_FILE ? { cert: env.TLS_CERT_FILE, key: env.TLS_KEY_FILE } : null
  if (tls && !(tls.cert && tls.key)) throw new Error("TLS needs both TLS_CERT_FILE and TLS_KEY_FILE")
  return { port: Number(env.PORT ?? 8080), admin, github, githubLogin, key, trustProxy: on(env.TRUST_PROXY), tls }
}

const sha = (s) => createHash("sha256").update(String(s)).digest()
const sign = (key, exp) => createHmac("sha256", key).update(String(exp)).digest("base64url")

export function makeSession(cfg, now = Date.now()) {
  const exp = now + SESSION_TTL
  return `${exp}.${sign(cfg.key, exp)}`
}

export function validSession(cfg, token, now = Date.now()) {
  const [exp, mac] = String(token ?? "").split(".")
  if (!exp || !mac || Number(exp) < now) return false
  const want = Buffer.from(sign(cfg.key, exp))
  const got = Buffer.from(mac)
  return got.length === want.length && timingSafeEqual(got, want)
}

export function checkLogin(cfg, username, password) {
  // Compare digests so length differences don't leak through timing.
  const userOk = timingSafeEqual(sha(username), sha(cfg.admin.username))
  const passOk = timingSafeEqual(sha(password), sha(cfg.admin.password))
  return userOk && passOk
}

export function safeFilename(name) {
  return /^[A-Za-z0-9][\w.-]{0,100}\.ya?ml$/.test(String(name ?? ""))
}

// shortcut: in-memory, per-process login throttle; with many replicas each counts separately.
const failures = new Map()
function throttled(ip, now = Date.now()) {
  const f = failures.get(ip)
  return f && f.count >= 5 && now - f.last < 60_000
}
function recordFailure(ip) {
  const f = failures.get(ip) ?? { count: 0, last: 0 }
  failures.set(ip, { count: f.count + 1, last: Date.now() })
}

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

async function readJson(req) {
  let raw = ""
  for await (const c of req) {
    raw += c
    if (raw.length > MAX_BODY) throw Object.assign(new Error("request too large"), { status: 413 })
  }
  try { return JSON.parse(raw) } catch { throw Object.assign(new Error("invalid JSON"), { status: 400 }) }
}

async function handleRules(req, res) {
  const body = await readJson(req)
  let base
  try {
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

async function handleCommit(cfg, req, res) {
  const { filename, content, message } = await readJson(req)
  if (!safeFilename(filename)) return send(res, 400, { error: "filename must look like name.yaml" })
  if (typeof content !== "string" || !content.trim()) return send(res, 400, { error: "nothing to commit" })
  const gh = cfg.github
  const file = [gh.dir, filename].filter(Boolean).join("/")
  const url = `${gh.api}/repos/${gh.repo}/contents/${file.split("/").map(encodeURIComponent).join("/")}`
  const headers = {
    Authorization: `Bearer ${gh.token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "grafana-to-prom-rules",
    "X-GitHub-Api-Version": "2022-11-28",
  }
  try {
    // Updating an existing file needs its blob sha.
    const cur = await fetch(`${url}?ref=${encodeURIComponent(gh.branch)}`, { headers, signal: AbortSignal.timeout(15000) })
    if (cur.status !== 200 && cur.status !== 404) throw new Error(`GitHub returned ${cur.status} reading ${file}`)
    const sha = cur.status === 200 ? (await cur.json()).sha : undefined
    const put = await fetch(url, {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        message: String(message || `Update ${file} from grafana-to-prom-rules`).slice(0, 500),
        content: Buffer.from(content).toString("base64"),
        branch: gh.branch,
        sha,
      }),
    })
    const out = await put.json().catch(() => ({}))
    if (!put.ok) throw new Error(`GitHub returned ${put.status}: ${out.message ?? ""}`)
    send(res, 200, { path: file, url: out.content?.html_url, commit: out.commit?.html_url, created: !sha })
  } catch (e) {
    send(res, 502, { error: e.message })
  }
}

// Behind an ingress every request comes from the proxy; its appended X-Forwarded-For entry is the real client.
export function clientIp(cfg, req) {
  const xff = cfg.trustProxy && String(req.headers["x-forwarded-for"] ?? "").split(",").pop().trim()
  return xff || req.socket.remoteAddress
}

// GitHub OAuth: an alternative way for the admin to sign in, limited to the allowed GitHub usernames.
const STATE_COOKIE = "g2p_oauth_state"
const redirect = (res, to, cookies = []) => res.writeHead(302, { Location: to, "Set-Cookie": cookies }).end()
const loginError = (res, msg) =>
  redirect(res, `/?login_error=${encodeURIComponent(msg)}`, [`${STATE_COOKIE}=; Path=/api/auth/github; HttpOnly; Max-Age=0`])

function secureFlag(req) {
  return req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted ? "; Secure" : ""
}

function sessionCookie(cfg, req) {
  return `${COOKIE}=${makeSession(cfg)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}${secureFlag(req)}`
}

function startGithubLogin(cfg, req, res) {
  const gl = cfg.githubLogin
  const state = randomBytes(24).toString("base64url")
  const url = new URL(`${gl.web}/login/oauth/authorize`)
  url.search = new URLSearchParams({ client_id: gl.clientId, redirect_uri: gl.redirectUri, state, allow_signup: "false" }).toString()
  // Lax, not Strict: the browser must send it on the top-level redirect back from GitHub.
  redirect(res, url.href, [`${STATE_COOKIE}=${state}; Path=/api/auth/github; HttpOnly; SameSite=Lax; Max-Age=600${secureFlag(req)}`])
}

export async function finishGithubLogin(cfg, req, res) {
  const gl = cfg.githubLogin
  const q = new URL(req.url, "http://x").searchParams
  if (q.get("error")) return loginError(res, `GitHub: ${q.get("error_description") || q.get("error")}`)
  const want = Buffer.from(cookie(req, STATE_COOKIE) ?? "")
  const got = Buffer.from(q.get("state") ?? "")
  if (!want.length || want.length !== got.length || !timingSafeEqual(want, got)) return loginError(res, "GitHub sign-in expired, try again")
  try {
    const tok = await fetch(`${gl.web}/login/oauth/access_token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "grafana-to-prom-rules" },
      body: JSON.stringify({ client_id: gl.clientId, client_secret: gl.clientSecret, code: q.get("code"), redirect_uri: gl.redirectUri }),
      signal: AbortSignal.timeout(15000),
    }).then((r) => r.json())
    if (!tok.access_token) return loginError(res, `GitHub: ${tok.error_description || tok.error || "no access token"}`)
    const user = await fetch(`${gl.api}/user`, {
      headers: { Authorization: `Bearer ${tok.access_token}`, Accept: "application/vnd.github+json", "User-Agent": "grafana-to-prom-rules" },
      signal: AbortSignal.timeout(15000),
    }).then((r) => r.json())
    if (!user.login || !gl.allowed.includes(String(user.login).toLowerCase()))
      return loginError(res, `GitHub user ${user.login ?? "?"} is not allowed to sign in`)
    console.log(`github sign-in: ${user.login}`)
    redirect(res, "/", [sessionCookie(cfg, req), `${STATE_COOKIE}=; Path=/api/auth/github; HttpOnly; Max-Age=0`])
  } catch (e) {
    loginError(res, `GitHub sign-in failed: ${e.message}`)
  }
}

async function handleLogin(cfg, req, res) {
  const ip = clientIp(cfg, req)
  if (throttled(ip)) return send(res, 429, { error: "too many attempts, wait a minute" })
  const { username, password } = await readJson(req)
  if (!checkLogin(cfg, username ?? "", password ?? "")) {
    recordFailure(ip)
    return send(res, 401, { error: "wrong username or password" })
  }
  failures.delete(ip)
  res.setHeader("Set-Cookie", sessionCookie(cfg, req))
  send(res, 200, { ok: true })
}

function cookie(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === name) return v.join("=")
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

const readTls = (tls) => ({ cert: readFileSync(tls.cert), key: readFileSync(tls.key) })

export function createServer(cfg) {
  const handler = async (req, res) => {
    try {
      const route = `${req.method} ${req.url}`
      if (req.url === "/healthz") return res.end("ok")
      if (!req.url.startsWith("/api/")) return req.method === "GET" ? serveStatic(req, res) : send(res, 405, { error: "method not allowed" })

      const authed = !cfg.admin || validSession(cfg, cookie(req, COOKIE))
      if (route === "GET /api/config")
        return send(res, 200, {
          adminEnabled: !!cfg.admin,
          githubLogin: !!cfg.githubLogin,
          authenticated: authed,
          github: cfg.github && authed ? { repo: cfg.github.repo, branch: cfg.github.branch, path: cfg.github.dir } : null,
        })
      if (route === "POST /api/login" && cfg.admin) return await handleLogin(cfg, req, res)
      if (cfg.githubLogin && req.method === "GET" && req.url === "/api/auth/github") return startGithubLogin(cfg, req, res)
      if (cfg.githubLogin && req.method === "GET" && req.url.startsWith("/api/auth/github/callback?")) return await finishGithubLogin(cfg, req, res)
      if (route === "POST /api/logout") {
        res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`)
        return send(res, 200, { ok: true })
      }
      if (!authed) return send(res, 401, { error: "login required" })
      // Cookie auth + JSON-only bodies: browsers can't send application/json cross-site without CORS preflight.
      if (req.method === "POST" && !String(req.headers["content-type"]).startsWith("application/json"))
        return send(res, 415, { error: "JSON body required" })
      if (route === "POST /api/rules") return await handleRules(req, res)
      if (route === "POST /api/github/commit" && cfg.github) return await handleCommit(cfg, req, res)
      send(res, 404, { error: "not found" })
    } catch (e) {
      send(res, e.status ?? 500, { error: e.status ? e.message : "internal error" })
    }
  }
  if (!cfg.tls) return http.createServer(handler)
  const server = https.createServer(readTls(cfg.tls), handler)
  // cert-manager renews the mounted Secret in place; pick up the new files without a restart.
  setInterval(() => {
    try { server.setSecureContext(readTls(cfg.tls)) } catch (e) { console.error(`TLS reload failed: ${e.message}`) }
  }, 3600_000).unref()
  return server
}

if (import.meta.main) {
  let cfg
  try { cfg = loadConfig() } catch (e) { console.error(`config error: ${e.message}`); process.exit(1) }
  createServer(cfg).listen(cfg.port, () =>
    console.log(
      `listening on ${cfg.tls ? "https" : "http"} :${cfg.port} (admin ${cfg.admin ? "on" : "off"}, github login ${cfg.githubLogin ? "on" : "off"}, github push ${cfg.github ? `on: ${cfg.github.repo}` : "off"})`,
    ),
  )
}
