import { connect as tlsConnect } from 'node:tls'

export type TransactionalEmail = {
  to: string
  subject: string
  text: string
  html: string
}

export interface TransactionalEmailSender {
  send(message: TransactionalEmail): Promise<void>
}

class ConsoleEmailSender implements TransactionalEmailSender {
  async send(message: TransactionalEmail): Promise<void> {
    console.log(`[email:development] to=${message.to} subject=${message.subject}\n${message.text}`)
  }
}

class ResendEmailSender implements TransactionalEmailSender {
  constructor(private readonly apiKey: string, private readonly from: string, private readonly replyTo?: string) {}

  async send(message: TransactionalEmail): Promise<void> {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [message.to], subject: message.subject, text: message.text, html: message.html, ...(this.replyTo ? { reply_to: this.replyTo } : {}) }),
    })
    if (!response.ok) throw new Error(`Transactional email delivery failed: ${await response.text()}`)
  }
}

class SmtpEmailSender implements TransactionalEmailSender {
  constructor(private readonly host: string, private readonly port: number, private readonly user: string, private readonly pass: string, private readonly from: string) {}

  async send(message: TransactionalEmail): Promise<void> {
    const socket = tlsConnect({ host: this.host, port: this.port, servername: this.host })
    socket.setTimeout(15000)
    let buffer = ''
    const nextLine = (): Promise<string> => new Promise((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf8')
        const lines = buffer.split('\r\n')
        for (let i = 0; i < lines.length - 1; i += 1) {
          const line = lines[i]
          if (/^\d{3} /.test(line)) { buffer = lines.slice(i + 1).join('\r\n'); cleanup(); resolve(line); return }
        }
      }
      const onError = (err: Error) => { cleanup(); reject(err) }
      const onTimeout = () => { cleanup(); reject(new Error('SMTP connection timed out')) }
      const cleanup = () => { socket.off('data', onData); socket.off('error', onError); socket.off('timeout', onTimeout) }
      socket.on('data', onData); socket.once('error', onError); socket.once('timeout', onTimeout)
    })
    const command = async (cmd: string, expectedPrefix: string): Promise<void> => {
      socket.write(`${cmd}\r\n`)
      const reply = await nextLine()
      if (!reply.startsWith(expectedPrefix)) throw new Error(`SMTP error (${cmd.split(' ')[0]}): ${reply}`)
    }
    try {
      const greeting = await nextLine()
      if (!greeting.startsWith('220')) throw new Error(`SMTP greeting failed: ${greeting}`)
      await command(`EHLO ${this.host}`, '250')
      await command('AUTH LOGIN', '334')
      await command(Buffer.from(this.user).toString('base64'), '334')
      await command(Buffer.from(this.pass).toString('base64'), '235')
      await command(`MAIL FROM:<${this.user}>`, '250')
      await command(`RCPT TO:<${message.to}>`, '250')
      await command('DATA', '354')
      const body = [`From: ${this.from}`, `To: ${message.to}`, `Subject: ${message.subject}`, 'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', '', message.html, '.'].join('\r\n')
      await command(body, '250')
      socket.write('QUIT\r\n')
    } finally {
      socket.end()
    }
  }
}

export function createTransactionalEmailSender(): TransactionalEmailSender {
  const smtpUser = (process.env.SMTP_USER ?? process.env.GMAIL_USER)?.trim()
  const smtpPass = (process.env.SMTP_PASS ?? process.env.GMAIL_APP_PASSWORD)?.replace(/\s+/g, '').trim()
  if (smtpUser && smtpPass) {
    const host = process.env.SMTP_HOST?.trim() || 'smtp.gmail.com'
    const port = Number(process.env.SMTP_PORT ?? 465)
    const from = process.env.EMAIL_FROM?.trim() || `Sajilo Studio <${smtpUser}>`
    return new SmtpEmailSender(host, port, smtpUser, smtpPass, from)
  }
  const apiKey = process.env.RESEND_API_KEY?.trim()
  const from = process.env.EMAIL_FROM?.trim()
  if (apiKey && from) return new ResendEmailSender(apiKey, from, process.env.EMAIL_REPLY_TO?.trim() || undefined)
  if (process.env.NODE_ENV === 'production') throw new Error('Transactional email is not configured; set SMTP_USER/SMTP_PASS or RESEND_API_KEY and EMAIL_FROM')
  return new ConsoleEmailSender()
}

export function verificationEmail(code: string, expiresAt: string): Omit<TransactionalEmail, 'to'> {
  return { subject: 'Your Sajilo Studio sign-in code', text: `Your sign-in code is ${code}. It expires at ${expiresAt}. If you did not request this, you can ignore this email.`, html: `<p>Your Sajilo Studio sign-in code is <strong>${code}</strong>.</p><p>It expires at ${expiresAt}.</p><p>If you did not request this, you can ignore this email.</p>` }
}

export function passwordResetEmail(code: string, expiresAt: string): Omit<TransactionalEmail, 'to'> {
  return { subject: 'Reset your Sajilo Studio password', text: `Your password reset code is ${code}. It expires at ${expiresAt}. If you did not request this, you can ignore this email.`, html: `<p>Your Sajilo Studio password reset code is <strong>${code}</strong>.</p><p>It expires at ${expiresAt}.</p><p>If you did not request this, you can ignore this email.</p>` }
}

export function teamInvitationEmail(inviteUrl: string, inviterName = 'A workspace owner'): Omit<TransactionalEmail, 'to'> {
  return { subject: 'You have been invited to Sajilo Studio', text: `${inviterName} invited you to collaborate in Sajilo Studio. Accept the invitation here: ${inviteUrl}`, html: `<p>${inviterName} invited you to collaborate in Sajilo Studio.</p><p><a href="${inviteUrl}">Accept the workspace invitation</a></p><p>This link expires in seven days.</p>` }
}

export function supportRequestEmail(input: { email: string; workspaceId: string; subject: string; message: string }): Omit<TransactionalEmail, 'to'> {
  return { subject: `[Sajilo support] ${input.subject}`, text: `From: ${input.email}\nWorkspace: ${input.workspaceId}\n\n${input.message}`, html: `<p><strong>From:</strong> ${escapeHtml(input.email)}<br><strong>Workspace:</strong> ${escapeHtml(input.workspaceId)}</p><p>${escapeHtml(input.message).replace(/\n/g, '<br>')}</p>` }
}

function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] ?? character)) }
