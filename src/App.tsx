import { useEffect, useMemo, useState } from "react"
import { CheckIcon, ClipboardIcon, DownloadIcon, FileCodeIcon, GitBranchIcon, Loader2Icon, LogOutIcon, PlugIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { convertRule, toYaml, type Format, type GrafanaRule } from "@/lib/convert"

// navigator.clipboard only exists on https/localhost; LAN deploys over plain http need the fallback.
async function copyText(text: string) {
  if (navigator.clipboard) return navigator.clipboard.writeText(text)
  const ta = Object.assign(document.createElement("textarea"), { value: text })
  document.body.append(ta)
  ta.select()
  document.execCommand("copy")
  ta.remove()
}

function Field({ id, label, ...props }: { id: string; label: string } & React.ComponentProps<typeof Input>) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} {...props} />
    </div>
  )
}

type Config = { adminEnabled: boolean; githubLogin: boolean; authenticated: boolean; github: { repo: string; branch: string; path: string } | null }

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? res.statusText)
  return data
}

// lucide dropped brand icons; this is the GitHub mark.
const GitHubMark = () => (
  <svg viewBox="0 0 16 16" aria-hidden="true" className="size-4 fill-current">
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
  </svg>
)

function Login({ onDone, github }: { onDone: () => void; github: boolean }) {
  const [username, setUsername] = useState("admin")
  const [password, setPassword] = useState("")
  // A failed GitHub sign-in comes back as /?login_error=…; show it once, then clean the address bar.
  const [error, setError] = useState(() => new URLSearchParams(location.search).get("login_error") ?? "")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (location.search) history.replaceState(null, "", "/")
  }, [])
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError("")
    try {
      await postJson("/api/login", { username, password })
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="grid h-svh place-items-center bg-muted/40 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Grafana alerts → Prometheus rules</CardTitle>
          <CardDescription>Sign in with the admin account.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="grid gap-4">
            <Field id="login-user" label="Username" required autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />
            <Field id="login-pass" label="Password" type="password" required autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
            <Button type="submit" disabled={busy}>{busy && <Loader2Icon className="animate-spin" />} Sign in</Button>
            {github && (
              <a href="/api/auth/github" className={buttonVariants({ variant: "outline" })}>
                <GitHubMark /> Sign in with GitHub
              </a>
            )}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </form>
        </CardContent>
      </Card>
    </div>
  )
}

export default function App() {
  const [config, setConfig] = useState<Config | null>(null)
  const refresh = () => fetch("/api/config").then((r) => r.json()).then(setConfig)
  useEffect(() => void refresh(), [])
  if (!config) return null
  if (config.adminEnabled && !config.authenticated) return <Login onDone={refresh} github={config.githubLogin} />
  return <Exporter config={config} onLogout={() => postJson("/api/logout", {}).then(refresh)} />
}

function Exporter({ config, onLogout }: { config: Config; onLogout: () => void }) {
  const [url, setUrl] = useState("")
  const [auth, setAuth] = useState<"token" | "basic">("token")
  const [token, setToken] = useState("")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [orgId, setOrgId] = useState("")
  const [insecure, setInsecure] = useState(false)
  const [groupName, setGroupName] = useState("grafana-alerts")
  const [format, setFormat] = useState<Format>("rules")
  const [rules, setRules] = useState<GrafanaRule[]>([])
  const [loaded, setLoaded] = useState(false)
  const [dsTypes, setDsTypes] = useState<Record<string, string>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [output, setOutput] = useState("")
  const [copied, setCopied] = useState(false)
  const [pushing, setPushing] = useState(false)
  const [pushResult, setPushResult] = useState<{ ok: boolean; text: string; href?: string } | null>(null)

  const converted = useMemo(() => rules.map((r) => convertRule(r, dsTypes)), [rules, dsTypes])
  const preview = useMemo(
    () => toYaml(groupName, converted.filter((c) => selected.has(c.uid)), format),
    [groupName, converted, selected, format],
  )
  const stale = output !== "" && output !== preview

  async function loadAlerts(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError("")
    try {
      const creds = auth === "token" ? { token } : { username, password }
      const data = await postJson("/api/rules", { url, orgId: orgId || undefined, insecure, ...creds })
      setRules(data.rules)
      setLoaded(true)
      setDsTypes(data.datasources)
      setSelected(new Set(data.rules.map((r: GrafanaRule) => r.uid)))
      setOutput("")
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }

  const toggle = (uid: string, on: boolean) =>
    setSelected((s) => {
      const n = new Set(s)
      if (on) n.add(uid)
      else n.delete(uid)
      return n
    })

  const filename = `${groupName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "rules"}.yaml`

  function download() {
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([output], { type: "application/yaml" }))
    a.download = filename
    a.click()
    URL.revokeObjectURL(a.href)
  }

  async function push() {
    setPushing(true)
    setPushResult(null)
    try {
      const r = await postJson("/api/github/commit", { filename, content: output })
      setPushResult({ ok: true, text: `${r.created ? "Created" : "Updated"} ${r.path}`, href: r.commit ?? r.url })
    } catch (err) {
      setPushResult({ ok: false, text: (err as Error).message })
    } finally {
      setPushing(false)
    }
  }

  async function copy() {
    await copyText(output)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="flex h-svh flex-col bg-muted/40">
      <header className="flex items-center gap-2 border-b bg-background px-6 py-3">
        <FileCodeIcon className="size-5" />
        <h1 className="font-semibold">Grafana alerts → Prometheus rules</h1>
        {config.adminEnabled && (
          <Button variant="ghost" size="sm" className="ml-auto" onClick={onLogout}>
            <LogOutIcon /> Sign out
          </Button>
        )}
      </header>

      <main className="grid min-h-0 flex-1 gap-4 p-4 lg:grid-cols-2">
        <Card className="min-h-0 overflow-y-auto">
          <CardHeader>
            <CardTitle>Grafana connection</CardTitle>
            <CardDescription>Credentials pass through the server to Grafana and are never stored.</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-6">
            <form onSubmit={loadAlerts} className="grid gap-4">
              <Field id="url" label="Grafana URL" type="url" required placeholder="https://grafana.example.com" value={url} onChange={(e) => setUrl(e.target.value)} />
              <Tabs value={auth} onValueChange={(v) => setAuth(v as "token" | "basic")}>
                <TabsList>
                  <TabsTrigger value="token">Service account token</TabsTrigger>
                  <TabsTrigger value="basic">Username / password</TabsTrigger>
                </TabsList>
              </Tabs>
              {auth === "token" ? (
                <Field id="token" label="Token" type="password" required autoComplete="off" placeholder="glsa_…" value={token} onChange={(e) => setToken(e.target.value)} />
              ) : (
                <div className="grid grid-cols-2 gap-4">
                  <Field id="user" label="Username" required autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} />
                  <Field id="pass" label="Password" type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
                </div>
              )}
              <div className="grid grid-cols-2 items-end gap-4">
                <Field id="org" label="Org ID (optional)" inputMode="numeric" placeholder="1" value={orgId} onChange={(e) => setOrgId(e.target.value)} />
                <Label className="h-9 font-normal">
                  <Checkbox checked={insecure} onCheckedChange={(v) => setInsecure(v === true)} />
                  Skip TLS verification
                </Label>
              </div>
              <Button type="submit" disabled={loading} className="justify-self-start">
                {loading ? <Loader2Icon className="animate-spin" /> : <PlugIcon />} Load alerts
              </Button>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            </form>

            <div className="grid gap-4 border-t pt-6">
              <Field id="group" label="Rule group name" required value={groupName} onChange={(e) => setGroupName(e.target.value)} />
              <div className="flex items-center justify-between">
                <Label>Alerts ({selected.size}/{rules.length} selected)</Label>
                {rules.length > 0 && (
                  <Button variant="ghost" size="sm" onClick={() => setSelected(selected.size === rules.length ? new Set() : new Set(rules.map((r) => r.uid)))}>
                    {selected.size === rules.length ? "Select none" : "Select all"}
                  </Button>
                )}
              </div>
              {rules.length === 0 ? (
                <p role="status" className="text-sm text-muted-foreground">
                  {loaded
                    ? "Grafana has no Grafana-managed alert rules. Rules from Prometheus or Mimir data sources already are Prometheus rules, so there is nothing to convert."
                    : "Load alerts from Grafana to choose which ones to export."}
                </p>
              ) : (
                <ul className="grid gap-1 rounded-lg border p-2">
                  {converted.map((c, i) => (
                    <li key={c.uid}>
                      <Label className="items-start gap-3 rounded-md p-2 font-normal hover:bg-muted">
                        <Checkbox className="mt-0.5" checked={selected.has(c.uid)} onCheckedChange={(v) => toggle(c.uid, v === true)} />
                        <span className="grid gap-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">{c.title}</span>
                            {rules[i].ruleGroup && <Badge variant="outline">{rules[i].ruleGroup}</Badge>}
                            {c.error && <Badge variant="destructive">will be skipped</Badge>}
                            {!c.error && c.warnings.length > 0 && <Badge variant="secondary">review</Badge>}
                          </span>
                          {(c.error ? [c.error] : c.warnings).map((w) => (
                            <span key={w} className="text-xs text-muted-foreground">{w}</span>
                          ))}
                        </span>
                      </Label>
                    </li>
                  ))}
                </ul>
              )}
              <div className="grid gap-1.5">
                <Label>Output format</Label>
                <Tabs value={format} onValueChange={(v) => setFormat(v as Format)}>
                  <TabsList>
                    <TabsTrigger value="rules">Prometheus rules file</TabsTrigger>
                    <TabsTrigger value="crd">PrometheusRule (Kubernetes)</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="min-h-0">
          <CardHeader>
            <CardTitle>Preview</CardTitle>
            <CardDescription>
              {stale ? "Selection changed — click Generate YAML to update." : "Generated YAML appears here."}
            </CardDescription>
          </CardHeader>
          <CardContent className="min-h-0 flex-1">
            <pre className="h-full overflow-auto rounded-lg bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-100">
              {output || <span className="text-zinc-500">{"# Load alerts, select them, then Generate YAML"}</span>}
            </pre>
          </CardContent>
        </Card>
      </main>

      <footer className="flex items-center gap-2 border-t bg-background px-6 py-3">
        <Button onClick={() => setOutput(preview)} disabled={selected.size === 0}>
          <FileCodeIcon /> Generate YAML
        </Button>
        <Button variant="outline" onClick={download} disabled={!output}>
          <DownloadIcon /> Download YAML
        </Button>
        {config.github && (
          <Button variant="outline" onClick={push} disabled={!output || stale || pushing} title={`Commit ${filename} to ${config.github.repo}@${config.github.branch}/${config.github.path}`}>
            {pushing ? <Loader2Icon className="animate-spin" /> : <GitBranchIcon />} Push to GitHub
          </Button>
        )}
        {pushResult && (
          <span role="status" className={`text-sm ${pushResult.ok ? "text-muted-foreground" : "text-destructive"}`}>
            {pushResult.href ? <a className="underline" href={pushResult.href} target="_blank" rel="noreferrer">{pushResult.text}</a> : pushResult.text}
          </span>
        )}
        <Button variant="outline" className="ml-auto" onClick={copy} disabled={!output}>
          {copied ? <CheckIcon /> : <ClipboardIcon />} {copied ? "Copied" : "Copy to clipboard"}
        </Button>
      </footer>
    </div>
  )
}
