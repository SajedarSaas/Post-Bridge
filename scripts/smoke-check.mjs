const apiOrigin = (process.env.SMOKE_API_ORIGIN ?? 'http://localhost:8787').replace(/\/$/, '')
const mcpOrigin = (process.env.SMOKE_MCP_ORIGIN ?? 'http://localhost:8795').replace(/\/$/, '')

async function check(name, url, expected = 200, headers = {}) {
  const response = await fetch(url, { headers })
  const body = await response.text()
  if (response.status !== expected) throw new Error(`${name} returned ${response.status}: ${body.slice(0, 240)}`)
  console.log(`ok  ${name} (${response.status})`)
  return body
}

await check('API liveness', `${apiOrigin}/healthz`)
await check('API readiness', `${apiOrigin}/readyz`)
await check('API metrics', `${apiOrigin}/metrics`)
const discovery = JSON.parse(await check('MCP OAuth discovery', `${mcpOrigin}/.well-known/oauth-authorization-server`))
for (const key of ['authorization_endpoint', 'token_endpoint', 'revocation_endpoint', 'registration_endpoint']) {
  if (typeof discovery[key] !== 'string') throw new Error(`MCP discovery is missing ${key}`)
}
console.log('ok  MCP discovery endpoints')

if (process.env.SMOKE_API_KEY) {
  await check('Developer API authentication', `${apiOrigin}/v1/models`, 200, { authorization: `Bearer ${process.env.SMOKE_API_KEY}` })
} else {
  console.log('skip Developer API authentication (set SMOKE_API_KEY to enable)')
}
