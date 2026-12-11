import type { Pool } from 'pg'

export type CaptionRequest = { workspaceId: string; prompt: string; language?: string; tone?: string; platform?: string }
export type CaptionResult = { text: string; creditsRemaining: number }

export class AiService {
  private readonly localUsage = new Map<string, { month: string; used: number }>()
  constructor(private readonly pool?: Pool) {}

  async generateCaption(input: CaptionRequest): Promise<CaptionResult> {
    const prompt = input.prompt.trim().slice(0, 2000)
    if (prompt.length < 3) throw new Error('Describe what the caption should be about')
    const apiKey = process.env.OPENAI_API_KEY?.trim()
    const limit = Math.max(1, Number(process.env.AI_MONTHLY_CREDITS ?? 100))
    const creditsRemaining = await this.reserveCredit(input.workspaceId, limit)
    if (!apiKey) {
      if (process.env.NODE_ENV === 'production' && process.env.AI_LOCAL_FALLBACK !== '1') throw new Error('AI generation is not configured; set OPENAI_API_KEY')
      const clean = prompt.replace(/\s+/g, ' ').trim()
      const lang = (input.language ?? 'English').toLowerCase()
      const isNepali = lang.includes('nepali') || lang.includes('नेपाली')
      const text = isNepali
        ? `${clean} — आजै सुरु गर्नुहोस्! ✨ #Nepal #SajiloStudio`
        : `${clean} — published consistently across all your channels. ✨`
      return { text, creditsRemaining }
    }
    const context = [`Write one social caption about: ${prompt}`, input.language ? `Language: ${input.language}` : 'Language: English', input.tone ? `Tone: ${input.tone}` : 'Tone: clear and friendly', input.platform ? `Platform: ${input.platform}` : '', 'Return only the caption, with no quotation marks or explanation.'].filter(Boolean).join('\n')
    const response = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini', input: context }), signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`AI provider request failed: ${await response.text()}`)
    const payload = await response.json() as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> }
    const text = payload.output_text?.trim() || payload.output?.flatMap((item) => item.content ?? []).map((item) => item.text ?? '').join('').trim()
    if (!text) throw new Error('AI provider returned no caption')
    return { text, creditsRemaining }
  }

  private async reserveCredit(workspaceId: string, limit: number): Promise<number> {
    if (this.pool) {
      const client = await this.pool.connect()
      try {
        await client.query('begin')
        await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`ai:${workspaceId}`])
        const result = await client.query<{ credits_used: number }>(`insert into ai_credit_usage (workspace_id, period_start, credits_used) values ($1, date_trunc('month', now())::date, 1) on conflict (workspace_id) do update set period_start = case when ai_credit_usage.period_start < date_trunc('month', now())::date then date_trunc('month', now())::date else ai_credit_usage.period_start end, credits_used = case when ai_credit_usage.period_start < date_trunc('month', now())::date then 1 else ai_credit_usage.credits_used + 1 end returning credits_used`, [workspaceId])
        const used = Number(result.rows[0]?.credits_used ?? 0)
        if (used > limit) { await client.query('rollback'); throw new Error(`AI monthly credit limit reached (${limit})`) }
        await client.query('commit')
        return limit - used
      } catch (error) { await client.query('rollback').catch(() => undefined); throw error } finally { client.release() }
    }
    const month = new Date().toISOString().slice(0, 7); const current = this.localUsage.get(workspaceId); const used = current?.month === month ? current.used + 1 : 1
    if (used > limit) throw new Error(`AI monthly credit limit reached (${limit})`)
    this.localUsage.set(workspaceId, { month, used }); return limit - used
  }
}
