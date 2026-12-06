import assert from "node:assert/strict"
import http from "node:http"
import https from "node:https"
import type { AddressInfo } from "node:net"
import { after, before, test } from "node:test"
import { checkLogin, clientIp, createServer, loadConfig, makeSession, safeFilename, validSession } from "../server.js"

const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)))

test("config: admin and github are opt-in and validated", () => {
  assert.equal(loadConfig({}).admin, null)
  assert.throws(() => loadConfig({ ADMIN_ENABLED: "true" }), /ADMIN_PASSWORD/)
  assert.throws(() => loadConfig({ GITHUB_ENABLED: "true", GITHUB_REPO: "a/b", GITHUB_TOKEN: "x" }), /needs ADMIN_ENABLED/)
  assert.throws(() => loadConfig({ ADMIN_ENABLED: "1", ADMIN_PASSWORD: "p", GITHUB_ENABLED: "1", GITHUB_REPO: "nope", GITHUB_TOKEN: "x" }), /owner\/name/)
  const c = loadConfig({ ADMIN_ENABLED: "1", ADMIN_PASSWORD: "p", GITHUB_ENABLED: "1", GITHUB_REPO: "a/b", GITHUB_TOKEN: "x", GITHUB_PATH: "/alerts/" })
  assert.deepEqual([c.admin!.username, c.github!.branch, c.github!.dir], ["admin", "main", "alerts"])
})

test("sessions and login", () => {
  const c = loadConfig({ ADMIN_ENABLED: "1", ADMIN_PASSWORD: "pw" })
  const s = makeSession(c, 1000)
  assert.ok(validSession(c, s, 2000))
  assert.ok(!validSession(c, s, 1000 + 13 * 3600 * 1000), "expired")
  assert.ok(!validSession(c, s.replace(/.$/, "A") === s ? s.replace(/.$/, "B") : s.replace(/.$/, "A"), 2000), "tampered")
  assert.ok(!validSession(loadConfig({ ADMIN_ENABLED: "1", ADMIN_PASSWORD: "changed" }), s, 2000), "password change invalidates")
  assert.ok(checkLogin(c, "admin", "pw"))
  assert.ok(!checkLogin(c, "admin", "p"))
  assert.ok(safeFilename("node-alerts.yaml") && !safeFilename("../x.yaml") && !safeFilename("a/b.yaml") && !safeFilename("x.sh"))
})

test("client IP for throttling: socket by default, last X-Forwarded-For only behind a trusted proxy", () => {
  const req = { headers: { "x-forwarded-for": "6.6.6.6, 10.0.0.9" }, socket: { remoteAddress: "10.1.1.1" } }
  assert.equal(clientIp(loadConfig({}), req), "10.1.1.1")
  assert.equal(clientIp(loadConfig({ TRUST_PROXY: "true" }), req), "10.0.0.9")
  assert.equal(clientIp(loadConfig({ TRUST_PROXY: "true" }), { headers: {}, socket: { remoteAddress: "10.1.1.1" } }), "10.1.1.1")
})

test("TLS: both files required; serves https with them", async () => {
  assert.throws(() => loadConfig({ TLS_CERT_FILE: "/x" }), /both/)
  const dir = new URL("./fixtures/", import.meta.url).pathname
  const srv = createServer(loadConfig({ TLS_CERT_FILE: dir + "tls.crt", TLS_KEY_FILE: dir + "tls.key" }))
  await new Promise<void>((r) => srv.listen(0, r))
  const port = (srv.address() as AddressInfo).port
  const body = await new Promise<string>((resolve, reject) =>
    https.get({ host: "127.0.0.1", port, path: "/healthz", rejectUnauthorized: false }, (res) => {
      let d = ""
      res.on("data", (c) => (d += c)).on("end", () => resolve(d))
    }).on("error", reject))
  srv.close()
  assert.equal(body, "ok")
})

// Fake GitHub contents API: remembers files, checks the token.
const files = new Map<string, string>()
const gh = http.createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer ghtest") return res.writeHead(401).end("{}")
  const p = decodeURIComponent(new URL(req.url!, "http://x").pathname.replace("/repos/o/r/contents/", ""))
  if (req.method === "GET") return files.has(p) ? res.end(JSON.stringify({ sha: "s1" })) : res.writeHead(404).end("{}")
  let raw = ""
  for await (const c of req) raw += c
  const body = JSON.parse(raw)
  if (files.has(p) !== (body.sha === "s1")) return res.writeHead(409).end('{"message":"sha mismatch"}')
  files.set(p, Buffer.from(body.content, "base64").toString())
  res.end(JSON.stringify({ content: { html_url: `https://gh/${p}` }, commit: { html_url: "https://gh/c/1" } }))
})
let base = ""
let app: http.Server
before(async () => {
  const ghUrl = await listen(gh)
  app = createServer(loadConfig({
    ADMIN_ENABLED: "1", ADMIN_PASSWORD: "pw", GITHUB_ENABLED: "1", GITHUB_REPO: "o/r", GITHUB_TOKEN: "ghtest", GITHUB_API_URL: ghUrl,
  }))
  base = await listen(app)
})
after(() => { app.close(); gh.close() })

const post = (p: string, body: unknown, cookie = "") =>
  fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) })

test("API is locked until login; github commit creates then updates", async () => {
  assert.equal((await post("/api/rules", { url: "http://x" })).status, 401)
  assert.equal((await (await fetch(base + "/api/config")).json()).github, null, "github config hidden before login")
  assert.equal((await post("/api/login", { username: "admin", password: "bad" })).status, 401)

  const login = await post("/api/login", { username: "admin", password: "pw" })
  assert.equal(login.status, 200)
  const cookie = login.headers.get("set-cookie")!.split(";")[0]
  assert.match(login.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/)

  const cfg = await (await fetch(base + "/api/config", { headers: { cookie } })).json()
  assert.deepEqual(cfg, { adminEnabled: true, githubLogin: false, authenticated: true, github: { repo: "o/r", branch: "main", path: "rules" } })

  assert.equal((await post("/api/github/commit", { filename: "../evil.yaml", content: "x" }, cookie)).status, 400)
  const first = await (await post("/api/github/commit", { filename: "a.yaml", content: "groups: []\n" }, cookie)).json()
  assert.deepEqual([first.path, first.created], ["rules/a.yaml", true])
  const second = await (await post("/api/github/commit", { filename: "a.yaml", content: "groups: [1]\n" }, cookie)).json()
  assert.equal(second.created, false)
  assert.equal(files.get("rules/a.yaml"), "groups: [1]\n")
})

test("login throttle after 5 failures", async () => {
  for (let i = 0; i < 5; i++) await post("/api/login", { username: "admin", password: "nope" })
  assert.equal((await post("/api/login", { username: "admin", password: "pw" })).status, 429)
})

test("github login config is validated", () => {
  const base = { ADMIN_ENABLED: "1", ADMIN_PASSWORD: "p", GITHUB_LOGIN_ENABLED: "1", GITHUB_LOGIN_CLIENT_ID: "id", GITHUB_LOGIN_CLIENT_SECRET: "s" }
  assert.throws(() => loadConfig({ GITHUB_LOGIN_ENABLED: "1" }), /needs ADMIN_ENABLED/)
  assert.throws(() => loadConfig({ ...base, PUBLIC_URL: "https://x" }), /ALLOWED_USERS/)
  assert.throws(() => loadConfig({ ...base, GITHUB_LOGIN_ALLOWED_USERS: "a" }), /PUBLIC_URL/)
  const c = loadConfig({ ...base, GITHUB_LOGIN_ALLOWED_USERS: " Alice , bob ", PUBLIC_URL: "https://10.0.0.1/" })
  assert.deepEqual(c.githubLogin!.allowed, ["alice", "bob"])
  assert.equal(c.githubLogin!.redirectUri, "https://10.0.0.1/api/auth/github/callback")
})

test("github login: state check, allowlist, session", async () => {
  // Fake github.com + api.github.com: code "c-alice" belongs to Alice, "c-eve" to eve.
  const fake = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json")
    if (req.url === "/login/oauth/access_token") {
      let raw = ""
      for await (const c of req) raw += c
      const b = JSON.parse(raw)
      if (b.client_secret !== "sec") return res.end('{"error":"bad_client"}')
      return res.end(JSON.stringify({ access_token: `t-${b.code}` }))
    }
    if (req.url === "/user") return res.end(JSON.stringify({ login: req.headers.authorization === "Bearer t-c-alice" ? "Alice" : "eve" }))
    res.writeHead(404).end("{}")
  })
  const fakeUrl = await listen(fake)
  const srv = createServer(loadConfig({
    ADMIN_ENABLED: "1", ADMIN_PASSWORD: "pw", GITHUB_LOGIN_ENABLED: "1", GITHUB_LOGIN_CLIENT_ID: "cid", GITHUB_LOGIN_CLIENT_SECRET: "sec",
    GITHUB_LOGIN_ALLOWED_USERS: "alice", PUBLIC_URL: "https://g2p.test", GITHUB_URL: fakeUrl, GITHUB_API_URL: fakeUrl,
  }))
  const url = await listen(srv)
  try {
    assert.equal((await (await fetch(url + "/api/config")).json()).githubLogin, true)
    const start = await fetch(url + "/api/auth/github", { redirect: "manual" })
    const loc = new URL(start.headers.get("location")!)
    assert.equal(loc.origin + loc.pathname, fakeUrl + "/login/oauth/authorize")
    assert.equal(loc.searchParams.get("redirect_uri"), "https://g2p.test/api/auth/github/callback")
    const state = loc.searchParams.get("state")!
    const stateCookie = start.headers.get("set-cookie")!.split(";")[0]
    assert.match(start.headers.get("set-cookie")!, /SameSite=Lax/)

    const cb = (code: string, st: string, cookie = stateCookie) =>
      fetch(`${url}/api/auth/github/callback?code=${code}&state=${st}`, { redirect: "manual", headers: { cookie } })

    let r = await cb("c-alice", "forged")
    assert.match(r.headers.get("location")!, /login_error=.*expired/)
    r = await cb("c-alice", state, "")
    assert.match(r.headers.get("location")!, /login_error/)
    r = await cb("c-eve", state)
    assert.match(decodeURIComponent(r.headers.get("location")!), /eve is not allowed/)
    assert.doesNotMatch(r.headers.get("set-cookie") ?? "", /g2p_session=\d/)

    r = await cb("c-alice", state)
    assert.equal(r.headers.get("location"), "/")
    const session = r.headers.getSetCookie().find((c) => c.startsWith("g2p_session="))!.split(";")[0]
    const cfg = await (await fetch(url + "/api/config", { headers: { cookie: session } })).json()
    assert.equal(cfg.authenticated, true)
  } finally {
    srv.close()
    fake.close()
  }
})
