# grafana-to-prom-rules

A small web tool that exports **Grafana-managed alert rules** as **Prometheus alerting rules**. It can output a plain rules file (`rule_files:`) or a `PrometheusRule` resource for the Prometheus Operator / kube-prometheus-stack.

![screenshot](docs/screenshot.png)

1. Enter the Grafana URL and a service-account token (or a username and password). Optionally add an org ID, or skip TLS verification for self-signed certificates.
2. Click **Load alerts** and pick the alerts to export. Fill in the rule group name.
3. Click **Generate YAML**, then **Download YAML** or **Copy to clipboard**.

Credentials go only to this app's server, which forwards them to Grafana (the browser can't call Grafana directly because of CORS). The server never logs or stores them. The service account needs permission to read alert rules (for example the Viewer role with alerting read access). Read access to datasources is optional; it lets the tool tell PromQL queries from other query types.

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
helm install g2p oci://ghcr.io/aice09/charts/grafana-to-prom-rules --version 0.1.0
# or from a checkout:
helm install g2p ./chart --set ingress.enabled=true --set ingress.host=g2p.example.com
```

See [chart/values.yaml](chart/values.yaml) for the image, service, ingress and resources settings.

> The server sends requests to whatever Grafana URL a user enters. Don't expose it publicly without authentication in front of it (for example an ingress auth annotation, or an internal-only ingress).

## License

MIT
