import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:net'

const execFileAsync = promisify(execFile)

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((error) => (error ? reject(error) : resolve(port)))
    })
  })
}

async function waitForReady(url: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // retry until ready
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

function startNodeProcess(args: string[], env: Record<string, string>): ChildProcess {
  return spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.killed) return
  child.kill('SIGTERM')
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL')
      resolve()
    }, 3000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

test('full end-to-end API, MCP, and CLI integration', async (t) => {
  const apiPort = await freePort()
  const mcpPort = await freePort()
  const apiOrigin = `http://127.0.0.1:${apiPort}`
  const mcpOrigin = `http://127.0.0.1:${mcpPort}`

  const apiProc = startNodeProcess(['--import', 'tsx', 'server/api/src/server.ts'], {
    PORT: String(apiPort),
    API_PUBLIC_ORIGIN: apiOrigin,
    APP_ORIGIN: 'http://127.0.0.1:5173',
    NODE_ENV: 'development',
    AUTH_DEBUG_CODES: '1',
    DISABLE_LOCAL_WORKER: '1',
  })

  const mcpProc = startNodeProcess(['apps/mcp/dist/server.js'], {
    MCP_PORT: String(mcpPort),
    MCP_PUBLIC_ORIGIN: mcpOrigin,
    POSTBRIDGE_API_URL: apiOrigin,
  })

  t.after(async () => {
    await stopProcess(mcpProc)
    await stopProcess(apiProc)
  })

  await waitForReady(`${apiOrigin}/readyz`)
  await waitForReady(`${mcpOrigin}/.well-known/oauth-authorization-server`)

  // 1. Health & Observability
  const health = await fetch(`${apiOrigin}/healthz`)
  assert.equal(health.status, 200)
  const metrics = await fetch(`${apiOrigin}/metrics`)
  assert.equal(metrics.status, 200)
  assert.match(await metrics.text(), /http_requests_total/)

  // 2. Auth: Email OTP, Password Auth, Password Reset, Session, Deletion, Logout
  const emailReq = await fetch(`${apiOrigin}/api/auth/email/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'otp@example.com' }),
  })
  assert.equal(emailReq.status, 200)
  const { debugCode } = (await emailReq.json()) as { debugCode: string }
  assert.equal(debugCode.length, 6)

  const emailVerify = await fetch(`${apiOrigin}/api/auth/email/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'otp@example.com', code: debugCode }),
  })
  assert.equal(emailVerify.status, 200)
  const otpSession = (await emailVerify.json()) as { token: string }
  assert.ok(otpSession.token)

  const pwReg = await fetch(`${apiOrigin}/api/auth/password/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'pw@example.com', password: 'supersecret123', displayName: 'PW User' }),
  })
  assert.equal(pwReg.status, 200)

  const resetReq = await fetch(`${apiOrigin}/api/auth/password/reset/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'pw@example.com' }),
  })
  assert.equal(resetReq.status, 200)
  const { debugCode: resetCode } = (await resetReq.json()) as { debugCode: string }
  const resetConfirm = await fetch(`${apiOrigin}/api/auth/password/reset/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'pw@example.com', code: resetCode, password: 'newpassword123' }),
  })
  assert.equal(resetConfirm.status, 200)

  const pwLogin = await fetch(`${apiOrigin}/api/auth/password/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'pw@example.com', password: 'newpassword123' }),
  })
  assert.equal(pwLogin.status, 200)

  // Demo session for full workspace flow
  const demoRes = await fetch(`${apiOrigin}/api/auth/demo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'aayush@studio.com' }),
  })
  assert.equal(demoRes.status, 200)
  const { token } = (await demoRes.json()) as { token: string }
  const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

  const sessionRes = await fetch(`${apiOrigin}/api/auth/session`, { headers: authHeaders })
  assert.equal(sessionRes.status, 200)

  // Account deletion request & cancel
  const delCreate = await fetch(`${apiOrigin}/api/account/deletion-request`, { method: 'POST', headers: authHeaders })
  assert.equal(delCreate.status, 202)
  const delCancel = await fetch(`${apiOrigin}/api/account/deletion-request`, { method: 'DELETE', headers: authHeaders })
  assert.equal(delCancel.status, 200)

  // 3. Workspaces, Billing, Groups, Team, Support, AI
  const wsList = await fetch(`${apiOrigin}/api/workspaces`, { headers: authHeaders })
  assert.equal(wsList.status, 200)
  const wsCreate = await fetch(`${apiOrigin}/api/workspaces`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: 'Campaign Workspace', timezone: 'Asia/Kathmandu' }),
  })
  assert.equal(wsCreate.status, 201)

  const billingRes = await fetch(`${apiOrigin}/api/billing`, { headers: authHeaders })
  assert.equal(billingRes.status, 200)
  const billingPayload = (await billingRes.json()) as { subscription: { plan: string } }
  assert.equal(billingPayload.subscription.plan, 'marketer')

  const groupRes = await fetch(`${apiOrigin}/api/groups`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: 'Core Socials', connectionIds: ['connection-facebook', 'connection-instagram'] }),
  })
  assert.equal(groupRes.status, 201)
  const { group } = (await groupRes.json()) as { group: { id: string } }
  const groupDel = await fetch(`${apiOrigin}/api/groups/${group.id}`, { method: 'DELETE', headers: authHeaders })
  assert.equal(groupDel.status, 204)

  const teamRes = await fetch(`${apiOrigin}/api/team`, { headers: authHeaders })
  assert.equal(teamRes.status, 200)

  const supportRes = await fetch(`${apiOrigin}/api/support`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ subject: 'Test inquiry', message: 'Testing support widget route end-to-end.' }),
  })
  assert.equal(supportRes.status, 202)

  const aiRes = await fetch(`${apiOrigin}/api/ai/caption`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ prompt: 'Launch announcement for Sajilo Studio', language: 'Nepali', tone: 'concise' }),
  })
  assert.equal(aiRes.status, 200)
  const aiPayload = (await aiRes.json()) as { text: string; creditsRemaining: number }
  assert.match(aiPayload.text, /Sajilo Studio/)

  // 4. Media Upload & Public Signed URL
  const pngBytes = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngBytes)
  pngBytes.writeUInt32BE(800, 16)
  pngBytes.writeUInt32BE(600, 20)

  const signRes = await fetch(`${apiOrigin}/api/media/upload-url`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ fileName: 'hero.png', mimeType: 'image/png', byteSize: pngBytes.length }),
  })
  assert.equal(signRes.status, 200)
  const signed = (await signRes.json()) as { assetId: string; uploadUrl: string; objectKey: string }
  const putRes = await fetch(signed.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/png' },
    body: pngBytes,
  })
  assert.equal(putRes.status, 200)
  const publicRes = await fetch(signed.objectKey)
  assert.equal(publicRes.status, 200)
  assert.deepEqual(Buffer.from(await publicRes.arrayBuffer()), pngBytes)

  // 5. Posts (Immediate, Scheduled, Edit, Cancel, Delete, Bulk) & Recurring Schedules
  const immediateRes = await fetch(`${apiOrigin}/api/posts`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      caption: 'Hello from integration test',
      assetIds: [signed.assetId],
      assets: [{ id: signed.assetId, storageKey: signed.objectKey, kind: 'image', mimeType: 'image/png', byteSize: pngBytes.length }],
      destinations: [{ connectionId: 'connection-facebook', provider: 'facebook' }],
    }),
  })
  assert.equal(immediateRes.status, 201)
  const { post: immediatePost } = (await immediateRes.json()) as { post: { id: string; status: string } }
  assert.equal(immediatePost.status, 'published')

  const scheduledRes = await fetch(`${apiOrigin}/api/posts`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      caption: 'Scheduled post',
      scheduledFor: new Date(Date.now() + 3600_000).toISOString(),
      destinations: [{ connectionId: 'connection-x', provider: 'x' }],
    }),
  })
  assert.equal(scheduledRes.status, 201)
  const { post: scheduledPost } = (await scheduledRes.json()) as { post: { id: string } }

  const patchRes = await fetch(`${apiOrigin}/api/posts/${scheduledPost.id}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ caption: 'Updated scheduled post' }),
  })
  assert.equal(patchRes.status, 200)

  const cancelRes = await fetch(`${apiOrigin}/api/posts/${scheduledPost.id}/cancel`, { method: 'POST', headers: authHeaders })
  assert.equal(cancelRes.status, 200)

  const deleteRes = await fetch(`${apiOrigin}/api/posts/${scheduledPost.id}`, { method: 'DELETE', headers: authHeaders })
  assert.equal(deleteRes.status, 204)

  const bulkRes = await fetch(`${apiOrigin}/api/posts/bulk`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      posts: [
        { caption: 'Bulk 1', isDraft: true, destinations: [{ connectionId: 'connection-x', provider: 'x' }] },
        { caption: 'Bulk 2', isDraft: true, destinations: [{ connectionId: 'connection-linkedin', provider: 'linkedin' }] },
      ],
    }),
  })
  assert.equal(bulkRes.status, 201)

  const schedCreate = await fetch(`${apiOrigin}/api/recurring-schedules`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      caption: 'Weekly update',
      frequency: 'weekly',
      interval: 1,
      nextRunAt: new Date(Date.now() + 86400_000).toISOString(),
      destinations: [{ connectionId: 'connection-facebook', provider: 'facebook' }],
    }),
  })
  assert.equal(schedCreate.status, 201)
  const { schedule } = (await schedCreate.json()) as { schedule: { id: string } }
  const schedToggle = await fetch(`${apiOrigin}/api/recurring-schedules/${schedule.id}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ active: false }),
  })
  assert.equal(schedToggle.status, 200)
  const schedDelete = await fetch(`${apiOrigin}/api/recurring-schedules/${schedule.id}`, { method: 'DELETE', headers: authHeaders })
  assert.equal(schedDelete.status, 204)

  // 6. Analytics
  const syncRes = await fetch(`${apiOrigin}/api/analytics/sync`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ provider: 'facebook' }),
  })
  assert.equal(syncRes.status, 200)
  const analyticsList = await fetch(`${apiOrigin}/api/analytics?provider=facebook`, { headers: authHeaders })
  assert.equal(analyticsList.status, 200)

  // 7. Developer /v1 API & Idempotency
  const keyCreate = await fetch(`${apiOrigin}/api/keys`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ name: 'Integration key', scopes: ['read', 'write', 'analytics'] }),
  })
  assert.equal(keyCreate.status, 201)
  const { plaintextKey } = (await keyCreate.json()) as { plaintextKey: string }
  const v1Headers = { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' }

  const v1Models = await fetch(`${apiOrigin}/v1/models`, { headers: v1Headers })
  assert.equal(v1Models.status, 200)

  const idemKey = 'idem-test-key-0001'
  const v1Post1 = await fetch(`${apiOrigin}/v1/posts`, {
    method: 'POST',
    headers: { ...v1Headers, 'idempotency-key': idemKey },
    body: JSON.stringify({ caption: 'Idempotent v1 post', isDraft: true, destinations: [{ connectionId: 'connection-x', provider: 'x' }] }),
  })
  assert.equal(v1Post1.status, 201)
  const v1Post2 = await fetch(`${apiOrigin}/v1/posts`, {
    method: 'POST',
    headers: { ...v1Headers, 'idempotency-key': idemKey },
    body: JSON.stringify({ caption: 'Idempotent v1 post', isDraft: true, destinations: [{ connectionId: 'connection-x', provider: 'x' }] }),
  })
  assert.equal(v1Post2.status, 200)
  assert.equal(((await v1Post2.json()) as { idempotentReplay?: boolean }).idempotentReplay, true)

  const connectLinkRes = await fetch(`${apiOrigin}/v1/social-accounts/connect-link`, {
    method: 'POST',
    headers: v1Headers,
    body: JSON.stringify({ provider: 'facebook', externalReference: 'client-42' }),
  })
  assert.equal(connectLinkRes.status, 201)
  const { token: linkToken } = (await connectLinkRes.json()) as { token: string }
  const startLink = await fetch(`${apiOrigin}/api/connect-links/${linkToken}/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'facebook' }),
  })
  assert.equal(startLink.status, 200)

  // 8. MCP Server (OAuth Discovery, Dynamic Registration, Tools List & Call)
  const mcpReg = await fetch(`${mcpOrigin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Test MCP Client', redirect_uris: ['http://127.0.0.1/cb'] }),
  })
  assert.equal(mcpReg.status, 201)

  const mcpTools = await fetch(`${mcpOrigin}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(mcpTools.status, 200)
  const toolsJson = (await mcpTools.json()) as { result: { tools: Array<{ name: string }> } }
  assert.equal(toolsJson.result.tools.length, 18)

  const mcpCall = await fetch(`${mcpOrigin}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${plaintextKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_models', arguments: {} } }),
  })
  assert.equal(mcpCall.status, 200)
  const mcpCallJson = (await mcpCall.json()) as { result: { content: Array<{ text: string }> } }
  assert.match(mcpCallJson.result.content[0].text, /post-bridge-v1/)

  // 9. CLI against live API
  const { stdout: cliOut } = await execFileAsync(process.execPath, ['apps/cli/dist/index.js', 'accounts', 'list'], {
    cwd: process.cwd(),
    env: { ...process.env, POSTBRIDGE_API_KEY: plaintextKey, POSTBRIDGE_API_URL: apiOrigin },
  })
  assert.match(cliOut, /connection-facebook/)

  // 10. Logout revokes session
  const logoutRes = await fetch(`${apiOrigin}/api/auth/logout`, { method: 'POST', headers: authHeaders })
  assert.equal(logoutRes.status, 204)
  const afterLogout = await fetch(`${apiOrigin}/api/auth/session`, { headers: authHeaders })
  assert.equal(afterLogout.status, 401)
})
