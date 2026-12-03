---
name: opentelemetry
metadata:
  version: "1.1.0"
  tags: "agent-skill"
compatibility: "Node >=22.15 (OTel SDK) / runtime-agnostic (@opentelemetry/api)"
description: |
  Observability standards using OpenTelemetry. Use when instrumenting applications for distributed tracing, metrics, and structured logging, including GenAI/MCP `gen_ai.*` conventions and Prometheus `/metrics` hygiene. Do NOT use for Datadog-specific `pup`, dashboard, or Agent configs (use `datadog`), Prometheus/Grafana/Loki/Datadog stack or dashboard audits, Docker Compose monitoring topology (use `mysql-mcp-infrastructure`), or SQL query authoring.
  Triggers on: "OpenTelemetry", "OTel", "distributed tracing", "metrics", "structured logging", "OTLP", "telemetry".
---

# OpenTelemetry (OTel)

Production standards for instrumenting applications to achieve high-fidelity observability.

## When to Load

- Instrumenting Node.js/TypeScript services, MCP servers, or Cloudflare Workers with OpenTelemetry tracing, metrics, or logs
- Validating OTLP exporters, Prometheus `0.0.4` `/metrics` exposition, or `gen_ai.*` / `mcp.*` semantic conventions
- Do **not** load for Datadog `pup` CLI/dashboard workflows (`datadog`) or Compose monitoring-stack audits (`mysql-mcp-infrastructure`)

## 1. Distributed Tracing

- **Auto-Instrumentation & eBPF**: Rely heavily on auto-instrumentation and "OTel Blueprints." Manual spans are reserved specifically for complex business logic.
- **Trace Context Propagation**: Always propagate the `traceparent` and `tracestate` headers across HTTP and RPC boundaries (using W3C Trace Context).
- **Span Granularity**: Create spans for logical units of work. Avoid creating spans for every single function call (which causes overhead). Focus on:
  - Incoming HTTP requests
  - Database queries
  - GenAI Observability (tracking LLM calls, token exchanges, tool invocations)
  - Background task executions
- **Semantic Conventions**: Use standardized span attributes (e.g., `http.request.method`, `http.response.status_code`, `db.system.name`, `db.query.text`). Do not invent custom attribute names when standard ones exist.
- **GenAI & MCP Semantic Conventions**: When tracing LLM interactions, agent orchestration, or Model Context Protocol (MCP) tool calls, use official `gen_ai.*` and `mcp.*` semantic conventions (prefer `gen_ai.provider.name`, replacing deprecated `gen_ai.system`, alongside `gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, and `gen_ai.usage.output_tokens`). This ensures observability backends (like Datadog and Grafana) map AI token usage and latency accurately.

## 2. Span Implementation Guidelines

- **Status and Errors**: Explicitly set span status to `SpanStatusCode.ERROR` when an exception occurs, and record the exception object on the span.
- **Payloads**: Avoid logging sensitive PII or massive payloads in span attributes. Log structural identifiers (e.g., `user.id`, `tenant.id`).

```typescript
// Example: Creating a Span in Node.js
tracer.startActiveSpan('database.query', (span) => {
  try {
    span.setAttribute('db.query.text', queryText)
    const result = db.execute(queryText)
    span.setStatus({ code: SpanStatusCode.OK })
    return result
  } catch (error: unknown) {
    const err = error instanceof Error ? error : new Error(String(error))
    span.recordException(err)
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message })
    throw error
  } finally {
    span.end()
  }
})
```

## 3. Metrics & Exposition Hygiene

- **RED Metrics**: Focus on Rate (requests/sec), Errors (error rate), and Duration (latency distribution).
- **Histograms over Summaries**: Use Histograms for latency measurements to allow accurate percentile aggregations across distributed instances.
- **OTLP Cumulative Monotonic Sum Invariant**: Only export `aggregationTemporality: CUMULATIVE` with `isMonotonic: true` for values that strictly increase over the process lifetime. Snapshots of active resources that drop when connections close (such as open MySQL Router connection byte totals) must be emitted as `gauge` (or accumulated monotonically across closed connections), never as monotonic cumulative sums.
- **Prometheus 0.0.4 `/metrics` Hygiene**: Serve `Content-Type: text/plain; version=0.0.4; charset=utf-8`, escape `\`, `"`, and `\n` in label values, never emit `# HELP`/`# TYPE` headers with zero sample lines, and protect non-loopback `/metrics` listeners with `ALLOWED_HOSTS` / loopback Host validation or fail-closed bearer/OAuth authentication so scrape endpoints are never exposed unauthenticated.
- **Label Cardinality**: Normalize dynamic identifiers (session IDs, URI `?query` strings, `#fragments`) before using them as metric label values.

## 4. Exporters and Infrastructure

- **OTLP Exporters**: Always export telemetry using the OpenTelemetry Protocol (OTLP) via gRPC or HTTP to an OpenTelemetry Collector, rather than exporting directly to backend vendors (Datadog, Honeycomb) from the application.
- **Data Transport**: The ecosystem is adopting the OpenTelemetry Arrow Protocol (OTAP) for highly performant, columnar data transport.
- **Batching**: Use batch span processors (`BatchSpanProcessor`) in production to minimize performance overhead. Only use `SimpleSpanProcessor` for local debugging.
- **WSL2 Collector & Host Scrape Reachability**: For Windows host-to-WSL2 OTLP exports (e.g., `:4318`), use `localhost` forwarding and remove stale Windows `netsh interface portproxy` rules if localhost stops forwarding. Conversely, use `WINDOWS_HOST_IP` (derived dynamically from the WSL default gateway) so **WSL2 Docker containers** (`host.docker.internal:${WINDOWS_HOST_IP}`) can scrape or reach listeners running on the Windows host.

## 5. Cloudflare Workers Integration

- **Trace Exporters**: When running on Cloudflare Workers, standard OTLP exporters may fail due to runtime constraints. Use `@microlabs/otel-cf-workers` or specifically tailored fetch-based HTTP exporters for compatibility.
- **Context Preservation**: Always wrap the Worker's `fetch` handler or Scheduled handler using the telemetry wrapper to ensure trace context flows correctly through the V8 isolate.

## 6. Structured Logging

- **Native OTel Logs SDK**: The OpenTelemetry Logs signal is now stable. Prefer using the native OTel Logs SDK (or an OTel-native appender) to emit logs directly as OTLP rather than wrapping legacy, unstructured loggers.
- **Correlated Logs**: Ensure all log lines emit the current `trace_id` and `span_id`. This allows bridging between logs and traces. (The native OTel Logs SDK handles this automatically via Context).
- **JSON Format & Stdio Framing**: Output logs in JSON format in production (avoid unstructured string logging). For MCP stdio servers, always route structured JSON logs with `requestId` correlation to `stderr` so `stdout` JSON-RPC framing stays intact.

## 7. Security Gates

- **PII / Secrets Scrubbing**: Ensure sensitive PII, API keys, and secrets are scrubbed before logging attributes to spans or metrics. Never include passwords or tokens in trace attributes.
- **Audit Logging**: Configure each server's explicit audit log variable cleanly when separating live audit writes from metrics read-back (e.g., `AUDIT_LOG_PATH` + `--audit-log` in `mysql-mcp-exporter`, or `AUDIT_LOG` / `--audit-log` in `db-mcp`).

## 8. Related Skills

- **`datadog`**: OpenMetrics v2 scraping (`openmetrics_endpoint`, `timeout: 10`, `.count` counter translation), OTLP HTTP `:4318` ingestion, and `pup` CLI telemetry validation.
- **`mysql-mcp-infrastructure`**: Exporter Compose deployment, `ALLOWED_HOSTS`, `AUDIT_LOG_PATH`, and `mysql-router-telemetry` OTLP sidecar configuration.
- **`mysql-router`** & **`proxysql`**: Router REST API endpoints polled for OTLP telemetry and proxy connection-pool health.
- **`docker`** & **`wsl`**: Native WSL2 container networking (`host.docker.internal`, loopback relays) and Compose v5 deployment standards.

