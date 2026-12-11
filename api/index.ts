import type { IncomingMessage, ServerResponse } from 'node:http'
// @ts-ignore — generated during buildCommand by esbuild
import { ensureInitialized, handler } from './_bundle.mjs'

export default async function vercelHandler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    await ensureInitialized()
    await handler(request, response)
  } catch (error) {
    console.error('Vercel API error:', error)
    if (!response.headersSent) {
      response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'Internal server error' }))
    }
  }
}
