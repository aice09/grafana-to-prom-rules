import { useMemo, useState } from "react"
import { CheckIcon, ClipboardIcon, DownloadIcon, FileCodeIcon, Loader2Icon, PlugIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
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

export default function App() {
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
  const [dsTypes, setDsTypes] = useState<Record<string, string>>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [output, setOutput] = useState("")
  const [copied, setCopied] = useState(false)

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
      const res = await fetch("/api/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, orgId: orgId || undefined, insecure, ...creds }),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? res.statusText)
      setRules(data.rules)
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

  function download() {
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([output], { type: "application/yaml" }))
    a.download = `${groupName.toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "rules"}.yaml`
    a.click()
    URL.revokeObjectURL(a.href)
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
                <p className="text-sm text-muted-foreground">Load alerts from Grafana to choose which ones to export.</p>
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
        <Button variant="outline" className="ml-auto" onClick={copy} disabled={!output}>
          {copied ? <CheckIcon /> : <ClipboardIcon />} {copied ? "Copied" : "Copy to clipboard"}
        </Button>
      </footer>
    </div>
  )
}
