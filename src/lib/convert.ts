// Converts Grafana-managed alert rules (provisioning API shape) into Prometheus alerting rules.
// A Grafana rule is a pipeline of nodes (query -> reduce -> threshold/math) selected by `condition`;
// a Prometheus rule is one PromQL expression, so we walk back from the condition and compose it.
// Anything we cannot translate faithfully becomes an error (rule skipped) or a warning (rule kept, flagged).
import { Document, isSeq } from "yaml"

export type GrafanaQuery = {
  refId: string
  datasourceUid: string
  relativeTimeRange?: { from: number; to: number }
  model: Record<string, any>
}

export type GrafanaRule = {
  uid: string
  title: string
  condition: string
  data: GrafanaQuery[]
  for?: string
  keep_firing_for?: string
  labels?: Record<string, string>
  annotations?: Record<string, string>
  ruleGroup?: string
  folderUID?: string
  isPaused?: boolean
}

export type PromRule = {
  alert: string
  expr: string
  for?: string
  keep_firing_for?: string
  labels?: Record<string, string>
  annotations?: Record<string, string>
}

export type Converted = { uid: string; title: string; rule?: PromRule; error?: string; warnings: string[] }

const EXPR_DS = new Set(["__expr__", "-100"])
const PROM_TYPES = new Set(["prometheus", "grafana-amazonprometheus-datasource", "grafana-azure-monitor-datasource-prometheus"])
const OPS: Record<string, string> = { gt: ">", lt: "<", gte: ">=", lte: "<=", ge: ">=", le: "<=", eq: "==", ne: "!=" }
const OVER_TIME: Record<string, string> = {
  mean: "avg_over_time", max: "max_over_time", min: "min_over_time", sum: "sum_over_time", count: "count_over_time",
}
const COMPARISON = /[<>]=?|==|!=/

export function duration(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`
  if (seconds % 60 === 0) return `${seconds / 60}m`
  return `${seconds}s`
}

export function convertRule(rule: GrafanaRule, dsTypes: Record<string, string> = {}): Converted {
  const warnings: string[] = []
  const byRef = new Map(rule.data.map((d) => [d.refId, d]))

  const build = (ref: string, seen: Set<string>): string => {
    if (seen.has(ref)) throw new Error(`circular reference at ${ref}`)
    seen = new Set(seen).add(ref)
    const node = byRef.get(ref)
    if (!node) throw new Error(`unknown refId "${ref}"`)

    if (!EXPR_DS.has(node.datasourceUid)) {
      const type = dsTypes[node.datasourceUid]
      if (type && !PROM_TYPES.has(type)) throw new Error(`query ${ref} uses a "${type}" datasource, not PromQL`)
      if (!type) warnings.push(`datasource of query ${ref} is unknown; assumed Prometheus`)
      const expr = node.model?.expr
      if (typeof expr !== "string" || !expr.trim()) throw new Error(`query ${ref} has no PromQL expression`)
      return expr.trim()
    }

    const m = node.model
    switch (m.type) {
      case "reduce": {
        const inner = build(m.expression, seen)
        if (m.reducer === "last") return inner // instant query = last value
        const fn = OVER_TIME[m.reducer]
        if (!fn) throw new Error(`reducer "${m.reducer}" in ${ref} has no PromQL equivalent`)
        const from = byRef.get(m.expression)?.relativeTimeRange?.from
        if (!from) throw new Error(`reducer "${m.reducer}" in ${ref} needs the query's time range`)
        return `${fn}((${inner})[${duration(from)}:])`
      }
      case "threshold": {
        const inner = build(m.expression, seen)
        const cond = m.conditions?.[0]
        if (cond?.unloadEvaluator) warnings.push(`recovery threshold in ${ref} dropped (Prometheus has none)`)
        const ev = cond?.evaluator
        const [a, b] = ev?.params ?? []
        if (ev?.type in OPS) return `(${inner}) ${OPS[ev.type]} ${a}`
        if (ev?.type === "within_range") return `(${inner}) > ${a} and (${inner}) < ${b}`
        if (ev?.type === "outside_range") return `(${inner}) < ${a} or (${inner}) > ${b}`
        if (ev?.type === "within_range_included") return `(${inner}) >= ${a} and (${inner}) <= ${b}`
        if (ev?.type === "outside_range_included") return `(${inner}) <= ${a} or (${inner}) >= ${b}`
        throw new Error(`threshold type "${ev?.type}" in ${ref} is not supported`)
      }
      case "math": {
        warnings.push(`math expression in ${ref} translated textually; review it`)
        return String(m.expression)
          .replace(/\$\{?([A-Za-z0-9_]+)\}?/g, (_, r: string) => `(${build(r, seen)})`)
          .replace(/\s*&&\s*/g, " and ")
          .replace(/\s*\|\|\s*/g, " or ")
      }
      case "classic_conditions":
        throw new Error(`classic condition in ${ref} is not supported; rewrite it as reduce + threshold`)
      default:
        throw new Error(`expression type "${m?.type}" in ${ref} is not supported`)
    }
  }

  try {
    let expr = build(rule.condition, new Set())
    const top = byRef.get(rule.condition)
    // Grafana fires when the condition value is non-zero; Prometheus fires for every returned series.
    const filters = top?.model?.type === "threshold" || (top?.model?.type === "math" && COMPARISON.test(top.model.expression))
    if (!filters) expr = `(${expr}) != 0`

    const annotations = rule.annotations && Object.keys(rule.annotations).length ? rule.annotations : undefined
    if (annotations && Object.values(annotations).some((v) => /\$values\b/.test(v)))
      warnings.push("annotations use Grafana's $values, which Prometheus does not have")
    if (rule.isPaused) warnings.push("rule is paused in Grafana")

    const out: PromRule = { alert: rule.title, expr }
    if (rule.for && rule.for !== "0s") out.for = rule.for
    if (rule.keep_firing_for && rule.keep_firing_for !== "0s") out.keep_firing_for = rule.keep_firing_for
    if (rule.labels && Object.keys(rule.labels).length) out.labels = rule.labels
    if (annotations) out.annotations = annotations
    return { uid: rule.uid, title: rule.title, rule: out, warnings }
  } catch (e) {
    return { uid: rule.uid, title: rule.title, error: (e as Error).message, warnings }
  }
}

export type Format = "rules" | "crd"

export function toYaml(groupName: string, converted: Converted[], format: Format): string {
  const ok = converted.filter((c) => c.rule)
  const skipped = converted.filter((c) => c.error)
  const group = { name: groupName || "grafana-alerts", rules: ok.map((c) => c.rule) }
  const spec = { groups: [group] }
  const slug = group.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "grafana-alerts"
  const doc = new Document(
    format === "crd"
      ? { apiVersion: "monitoring.coreos.com/v1", kind: "PrometheusRule", metadata: { name: slug }, spec }
      : spec,
  )

  const rules = doc.getIn(format === "crd" ? ["spec", "groups", 0, "rules"] : ["groups", 0, "rules"])
  if (isSeq(rules))
    ok.forEach((c, i) => {
      if (c.warnings.length) (rules.items[i] as any).commentBefore = c.warnings.map((w) => ` WARNING: ${w}`).join("\n")
    })
  if (skipped.length)
    doc.commentBefore = ["Skipped (could not convert):", ...skipped.map((c) => `  ${c.title}: ${c.error}`)]
      .map((l) => ` ${l}`)
      .join("\n")
  return doc.toString({ lineWidth: 0 })
}
