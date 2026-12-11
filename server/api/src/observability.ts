type RequestMetric = { count: number; durationMs: number }

function label(value: string): string { return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n') }

export class ApiObservability {
  private readonly requests = new Map<string, RequestMetric>()
  private readonly startedAt = Date.now()

  recordRequest(method: string, pathname: string, status: number, durationMs: number): void {
    const key = `${method}|${pathname}|${status}`
    const metric = this.requests.get(key) ?? { count: 0, durationMs: 0 }
    metric.count += 1
    metric.durationMs += durationMs
    this.requests.set(key, metric)
  }

  log(event: string, fields: Record<string, unknown> = {}): void {
    process.stdout.write(`${JSON.stringify({ timestamp: new Date().toISOString(), service: 'post-bridge-api', event, ...fields })}\n`)
  }

  prometheus(): string {
    const lines = ['# HELP post_bridge_api_uptime_seconds API process uptime in seconds', '# TYPE post_bridge_api_uptime_seconds gauge', `post_bridge_api_uptime_seconds ${((Date.now() - this.startedAt) / 1000).toFixed(3)}`, '# HELP post_bridge_http_requests_total HTTP requests completed', '# TYPE post_bridge_http_requests_total counter', '# HELP post_bridge_http_request_duration_ms_total Sum of completed request durations', '# TYPE post_bridge_http_request_duration_ms_total counter']
    for (const [key, metric] of this.requests) {
      const [method, pathname, status] = key.split('|')
      const labels = `method="${label(method)}",path="${label(pathname)}",status="${label(status)}"`
      lines.push(`post_bridge_http_requests_total{${labels}} ${metric.count}`)
      lines.push(`post_bridge_http_request_duration_ms_total{${labels}} ${metric.durationMs.toFixed(3)}`)
    }
    return `${lines.join('\n')}\n`
  }
}
