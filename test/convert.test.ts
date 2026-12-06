import assert from "node:assert/strict"
import { test } from "node:test"
import { parse } from "yaml"
import { convertRule, toYaml, type GrafanaRule } from "../src/lib/convert.ts"

const q = (refId: string, expr: string, from = 600) => ({
  refId, datasourceUid: "prom1", relativeTimeRange: { from, to: 0 }, model: { refId, expr },
})
const ex = (refId: string, model: Record<string, unknown>) => ({ refId, datasourceUid: "__expr__", model: { refId, ...model } })
const ds = { prom1: "prometheus", loki1: "loki" }

const rule = (over: Partial<GrafanaRule>): GrafanaRule => ({
  uid: "u1", title: "HighCPU", condition: "C", for: "5m",
  labels: { severity: "warning" }, annotations: { summary: "CPU high on {{ $labels.instance }}" },
  data: [
    q("A", 'rate(node_cpu_seconds_total{mode!="idle"}[5m])'),
    ex("B", { type: "reduce", expression: "A", reducer: "last" }),
    ex("C", { type: "threshold", expression: "B", conditions: [{ evaluator: { type: "gt", params: [0.9] } }] }),
  ],
  ...over,
})

test("query -> reduce(last) -> threshold", () => {
  const c = convertRule(rule({}), ds)
  assert.equal(c.error, undefined)
  assert.equal(c.rule!.expr, '(rate(node_cpu_seconds_total{mode!="idle"}[5m])) > 0.9')
  assert.equal(c.rule!.for, "5m")
  assert.deepEqual(c.warnings, [])
})

test("reduce(mean) becomes avg_over_time over the query range", () => {
  const r = rule({})
  r.data[1].model.reducer = "mean"
  assert.equal(convertRule(r, ds).rule!.expr, "(avg_over_time((rate(node_cpu_seconds_total{mode!=\"idle\"}[5m]))[10m:])) > 0.9")
})

test("range thresholds", () => {
  const r = rule({})
  r.data[2].model.conditions = [{ evaluator: { type: "outside_range", params: [1, 5] } }]
  assert.match(convertRule(r, ds).rule!.expr, /< 1 or .* > 5$/)
})

test("math with comparison is not wrapped; plain query is", () => {
  const m = rule({ condition: "M", data: [q("A", "up"), ex("M", { type: "math", expression: "$A < 1 && $A >= 0" })] })
  const c = convertRule(m, ds)
  assert.equal(c.rule!.expr, "(up) < 1 and (up) >= 0")
  assert.equal(c.warnings.length, 1)
  assert.equal(convertRule(rule({ condition: "A" }), ds).rule!.expr, '(rate(node_cpu_seconds_total{mode!="idle"}[5m])) != 0')
})

test("unsupported inputs are errors, not silent output", () => {
  assert.match(convertRule(rule({ data: [{ ...q("A", "x"), datasourceUid: "loki1" }], condition: "A" }), ds).error!, /loki/)
  assert.match(convertRule(rule({ condition: "C", data: [q("A", "up"), ex("C", { type: "classic_conditions" })] }), ds).error!, /classic/)
  assert.match(convertRule(rule({ condition: "Z" }), ds).error!, /unknown refId/)
})

test("warnings: unknown datasource and $values", () => {
  const c = convertRule(rule({ annotations: { d: "{{ $values.B }}" } }), {})
  assert.equal(c.warnings.length, 2)
})

test("yaml output: plain rules file and PrometheusRule CRD", () => {
  const good = convertRule(rule({}), ds)
  const bad = convertRule(rule({ uid: "u2", title: "Broken", condition: "Z" }), ds)
  const plain = toYaml("node alerts", [good, bad], "rules")
  assert.match(plain, /^# Skipped/)
  assert.match(plain, /Broken: unknown refId/)
  assert.deepEqual(parse(plain).groups[0].rules, [good.rule])

  const crd = parse(toYaml("Node Alerts!", [good], "crd"))
  assert.equal(crd.kind, "PrometheusRule")
  assert.equal(crd.metadata.name, "node-alerts")
  assert.equal(crd.spec.groups[0].name, "Node Alerts!")
})
