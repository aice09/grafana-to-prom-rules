# grafana-to-prom-rules

A small web tool that exports **Grafana-managed alert rules** as **Prometheus alerting rules**. It can output a plain rules file (`rule_files:`) or a `PrometheusRule` resource for the Prometheus Operator / kube-prometheus-stack.

![screenshot](docs/screenshot.png)

1. Enter the Grafana URL and a service-account token (or a username and password). Optionally add an org ID, or skip TLS verification for self-signed certificates.
2. Click **Load alerts** and pick the alerts to export. Fill in the rule group name.
3. Click **Generate YAML**, then **Download YAML** or **Copy to clipboard**.

Credentials go only to this app's server, which forwards them to Grafana (the browser can't call Grafana directly because of CORS). The server never logs or stores them. The service account needs to read the alerting provisioning API: in open-source Grafana that means the **Admin** role (in Grafana Enterprise or Cloud, the "Alerting provisioning reader" role is enough). Give the token a short expiry. Read access to datasources is optional; it lets the tool tell PromQL queries from other query types.

## How rules are converted

A Grafana rule is a pipeline (query → reduce → threshold/math). A Prometheus rule is a single PromQL expression. The tool walks back from the rule's condition and composes one expression:

| Grafana | Prometheus |
|---|---|
| Prometheus query `A` | its `expr` |
| Reduce `last` | unchanged (an instant query is the last value) |
| Reduce `mean`/`max`/`min`/`sum`/`count` | `avg_over_time((expr)[<query range>:])` etc. |
| Threshold `gt`/`lt`/`gte`/`lte`/`eq`/`ne` | `(expr) > N` … |
| Threshold within/outside range | `… and …` / `… or …` |
| Math `$A > 5 && $B < 2` | `(A) > 5 and (B) < 2` (flagged for review) |
| Condition without a comparison | `(expr) != 0` (Grafana fires on non-zero) |
| `for`, `keep_firing_for`, labels, annotations | copied |

Rules that cannot be translated are **skipped** and listed in a comment at the top of the YAML: non-PromQL datasources (Loki, SQL, …), classic conditions, and unsupported reducers. Rules that convert with caveats get a `# WARNING:` comment: math expressions, dropped recovery thresholds, `$values` in annotations, paused rules, and unknown datasources. Not carried over: no-data and error states, notification settings, and the group evaluation interval.

## Run

Requires Node.js 26.

```sh
npm ci && npm run build && npm start   # http://localhost:8080 (set PORT to change)
npm run dev                            # UI with hot reload; run `npm start` alongside for /api
npm test                               # converter tests (node --test)
```

## Container

```sh
docker build -t grafana-to-prom-rules .
docker run -p 8080:8080 grafana-to-prom-rules
```

CI publishes images to `ghcr.io/aice09/grafana-to-prom-rules`, tagged `latest`, `sha-…`, and the version number on `v*` tags.

## Helm

```sh
helm install g2p oci://ghcr.io/aice09/charts/grafana-to-prom-rules --version 0.4.0
# or from a checkout:
helm install g2p ./chart --set ingress.enabled=true --set ingress.host=g2p.example.com
```

See [chart/values.yaml](chart/values.yaml) for the image, service, ingress and resources settings.

> The server sends requests to whatever Grafana URL a user enters. Turn on the admin account (below), or put authentication in front of it, before exposing it beyond a trusted network.

### HTTPS without an ingress

The app can serve HTTPS itself (env `TLS_CERT_FILE` / `TLS_KEY_FILE`; it reloads the files every hour, so renewed certificates are picked up). With Helm, for example on a MetalLB LoadBalancer IP signed by your own cert-manager CA:

```yaml
service:
  type: LoadBalancer
  port: 443
  externalTrafficPolicy: Local          # keeps the client IP for the login throttle
  annotations: { metallb.io/loadBalancerIPs: 10.0.0.10 }
tls:
  enabled: true
  certificate:
    issuerRef: { kind: ClusterIssuer, name: my-ca }
    ipAddresses: [10.0.0.10]
extraCaConfigMap: my-root-ca            # key ca.crt: trust Grafana certificates signed by a private CA
```

Use `tls.existingSecret` instead of `tls.certificate` to bring your own `kubernetes.io/tls` Secret. If you put an ingress in front of a TLS-enabled app, tell the ingress controller that the backend speaks HTTPS.

## Admin account and GitHub integration

Both are off by default and set only at install time. Nothing is configured inside the app, and there are no other users.

| Helm value | Env var | |
|---|---|---|
| `admin.enabled` | `ADMIN_ENABLED` | Require signing in before anything else works |
| `admin.username` | `ADMIN_USERNAME` | Default `admin` |
| `admin.password` / `admin.existingSecret` | `ADMIN_PASSWORD` | Required with the admin account. An existing Secret needs the key `admin-password` |
| `github.enabled` | `GITHUB_ENABLED` | Adds a **Push to GitHub** button. Requires the admin account |
| `github.repo` | `GITHUB_REPO` | `owner/name` |
| `github.branch` | `GITHUB_BRANCH` | Default `main` |
| `github.path` | `GITHUB_PATH` | Directory in the repo, default `rules`. The file is named after the rule group, e.g. `rules/node-alerts.yaml` |
| `github.apiUrl` | `GITHUB_API_URL` | Default `https://api.github.com`. Change it for GitHub Enterprise Server |
| `github.token` / `github.existingSecret` | `GITHUB_TOKEN` | Fine-grained token with **Contents: read and write** on that repo only. An existing Secret needs the key `github-token` |

```sh
kubectl create secret generic g2p-admin --from-literal=admin-password='…'
kubectl create secret generic g2p-github --from-literal=github-token='…'
helm install g2p oci://ghcr.io/aice09/charts/grafana-to-prom-rules --version 0.4.0 \
  --set admin.enabled=true,admin.existingSecret=g2p-admin \
  --set github.enabled=true,github.repo=my-org/monitoring,github.path=prometheus/rules,github.existingSecret=g2p-github
```

**Push to GitHub** commits the generated YAML directly to the configured branch. It creates the file, or updates it if it already exists. The commit message is `Update <path> from grafana-to-prom-rules`. Argo CD or Flux can then pick the file up. The token never reaches the browser.

### Sign in with GitHub

The admin can also sign in with a GitHub account. Only the usernames you list are let in, and password sign-in keeps working as a fallback.

1. In GitHub, go to **Settings → Developer settings → OAuth Apps → New OAuth App**. For an organization, use the organization's settings instead.
   - **Homepage URL:** the app's URL, e.g. `https://g2p.example.com`
   - **Authorization callback URL:** `https://g2p.example.com/api/auth/github/callback`

   GitHub never contacts this URL itself; only your browser follows it. A LAN address works.
2. Copy the client ID and generate a client secret.
3. Install with:
   ```sh
   helm upgrade g2p … --set githubLogin.enabled=true,githubLogin.clientId=Iv1.abc,githubLogin.publicUrl=https://g2p.example.com \
     --set 'githubLogin.allowedUsers={octocat}' --set githubLogin.existingSecret=g2p-github-login   # Secret key: github-client-secret
   ```

| Helm value | Env var |
|---|---|
| `githubLogin.enabled` | `GITHUB_LOGIN_ENABLED` (requires the admin account) |
| `githubLogin.clientId` | `GITHUB_LOGIN_CLIENT_ID` |
| `githubLogin.clientSecret` / `githubLogin.existingSecret` | `GITHUB_LOGIN_CLIENT_SECRET` |
| `githubLogin.allowedUsers` | `GITHUB_LOGIN_ALLOWED_USERS` (comma-separated, case-insensitive) |
| `githubLogin.publicUrl` | `PUBLIC_URL` (builds the callback URL) |
| `githubLogin.githubUrl` / `github.apiUrl` | `GITHUB_URL` / `GITHUB_API_URL` (for GitHub Enterprise Server) |

The app asks GitHub for no scopes, only the public profile, and uses the profile only to read the username. A one-time `state` cookie protects the redirect.

Sign-in sessions last 12 hours in an HttpOnly, SameSite=Strict cookie. Changing the admin password signs everyone out. After 5 failed sign-ins, the client IP is blocked for a minute. The limit is counted per pod. Behind a reverse proxy, the client IP comes from `X-Forwarded-For`. That is automatic with `ingress.enabled`; set `trustProxy: true` (env `TRUST_PROXY`) for any other proxy. Otherwise every user shares the proxy's address, and failed attempts by anyone can lock out the admin.

## License

MIT
