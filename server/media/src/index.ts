import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Pool } from 'pg'
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'

export const MAX_MEDIA_BYTES = 500 * 1024 * 1024

export interface SignedUploadRequest {
  workspaceId: string
  fileName: string
  mimeType: string
  byteSize: number
}

export interface SignedUpload {
  assetId: string
  objectKey: string
  uploadUrl: string
  expiresAt: string
  uploadMode?: 'proxy' | 'direct'
}

type UploadAsset = { request: SignedUploadRequest; bytes?: Buffer; expiresAt: number; token: string; receivedBytes?: number; uploaded?: boolean; width?: number; height?: number; durationSeconds?: number }
export type MediaMetadata = { width?: number; height?: number; durationSeconds?: number }
export type UploadChunkResult = { receivedBytes: number; complete: boolean }
export type MediaSummary = { assetId: string; fileName: string; mimeType: string; byteSize: number; uploaded: boolean }

function publicToken(assetId: string, expiresAt: number, secret: string): string {
  const payload = `${assetId}.${expiresAt}`
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`
}

function verifyPublicToken(assetId: string, token: string, secret: string): boolean {
  const [tokenAssetId, expiresAtText, signature] = token.split('.')
  const expiresAt = Number(expiresAtText)
  if (tokenAssetId !== assetId || !Number.isFinite(expiresAt) || expiresAt < Date.now() || !signature) return false
  const expected = publicToken(assetId, expiresAt, secret).split('.').at(-1)!
  const expectedBuffer = Buffer.from(expected); const actualBuffer = Buffer.from(signature)
  return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer)
}

function publicMediaUrl(assetId: string, apiOrigin: string, secret: string): string {
  const expiresAt = Date.now() + Number(process.env.MEDIA_PUBLIC_URL_TTL_SECONDS ?? 30 * 24 * 60 * 60) * 1000
  return `${apiOrigin}/api/media/${assetId}/content?token=${encodeURIComponent(publicToken(assetId, expiresAt, secret))}`
}

export function validateUpload(input: SignedUploadRequest): void {
  if (input.byteSize <= 0) throw new Error('Media file must not be empty')
  if (input.byteSize > MAX_MEDIA_BYTES) throw new Error('Media file exceeds the 500 MB limit')
  if (!['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime', 'application/pdf'].includes(input.mimeType)) {
    throw new Error(`Unsupported media type: ${input.mimeType}`)
  }
}

export function validateMediaBytes(mimeType: string, bytes: Buffer): void {
  const eicar = Buffer.from('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')
  if (bytes.includes(eicar)) throw new Error('Media failed malware scanning')
  const signature = bytes.subarray(0, 12)
  const valid = mimeType === 'image/jpeg' ? signature[0] === 0xff && signature[1] === 0xd8
    : mimeType === 'image/png' ? signature.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : mimeType === 'image/webp' ? signature.subarray(0, 4).toString() === 'RIFF' && signature.subarray(8, 12).toString() === 'WEBP'
        : mimeType === 'application/pdf' ? signature.subarray(0, 5).toString() === '%PDF-'
          : mimeType === 'video/mp4' || mimeType === 'video/quicktime' ? signature.subarray(4, 8).toString() === 'ftyp' : true
  if (!valid) throw new Error(`Uploaded bytes do not match declared media type ${mimeType}`)
}

export function inspectImageDimensions(mimeType: string, bytes: Buffer): { width: number; height: number } | undefined {
  if (mimeType === 'image/png' && bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  if (mimeType === 'image/webp' && bytes.length >= 30 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP' && bytes.subarray(12, 16).toString() === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
  if (mimeType !== 'image/jpeg' || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) { offset += 1; continue }
    const marker = bytes[offset + 1]; offset += 2
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) break
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) break
    const isFrame = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
    if (isFrame && length >= 7) return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) }
    offset += length
  }
  return undefined
}

const execFile = promisify(execFileCallback)

/** Probe video metadata when ffprobe is installed; uploads remain usable when it is not. */
export async function inspectVideoMetadata(mimeType: string, bytes: Buffer): Promise<MediaMetadata | undefined> {
  if (!mimeType.startsWith('video/')) return undefined
  const directory = await mkdtemp(join(tmpdir(), 'post-bridge-media-'))
  const file = join(directory, mimeType === 'video/quicktime' ? 'input.mov' : 'input.mp4')
  try {
    await writeFile(file, bytes)
    const { stdout } = await execFile('ffprobe', ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', file], { maxBuffer: 256 * 1024 })
    const parsed = JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number; duration?: string }>; format?: { duration?: string } }
    const stream = parsed.streams?.find((item) => item.width || item.height) ?? parsed.streams?.[0]
    const durationText = stream?.duration ?? parsed.format?.duration
    const durationSeconds = durationText && Number.isFinite(Number(durationText)) ? Number(durationText) : undefined
    return { width: stream?.width, height: stream?.height, durationSeconds }
  } catch {
    return undefined
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export interface MediaStore {
  createSignedUpload(input: SignedUploadRequest, apiOrigin: string): Promise<SignedUpload>
  completeUpload(assetId: string, bytes: Buffer, uploadToken?: string, workspaceId?: string): Promise<void>
  appendUploadChunk?(assetId: string, chunk: Buffer, offset: number, total: number, uploadToken?: string, workspaceId?: string): Promise<UploadChunkResult>
  get(assetId: string): Promise<{ request: SignedUploadRequest; bytes?: Buffer } | null>
  getPublic(assetId: string, token: string): Promise<{ mimeType: string; bytes: Buffer } | null>
  finalizeExternalUpload?(assetId: string, workspaceId: string): Promise<void>
  list(workspaceId: string): Promise<MediaSummary[]>
  delete(workspaceId: string, assetId: string): Promise<boolean>
}

export class LocalMediaStore implements MediaStore {
  private readonly assets = new Map<string, UploadAsset>()
  private readonly signingSecret: string

  constructor(signingSecret = process.env.MEDIA_SIGNING_SECRET ?? process.env.AUTH_SECRET ?? 'local-media-signing-secret') { this.signingSecret = signingSecret }

  private token(assetId: string, workspaceId: string, expiresAt: number): string {
    const payload = `${assetId}.${workspaceId}.${expiresAt}`
    return `${payload}.${createHmac('sha256', this.signingSecret).update(payload).digest('base64url')}`
  }

  async createSignedUpload(input: SignedUploadRequest, apiOrigin: string): Promise<SignedUpload> {
    validateUpload(input)
    const assetId = crypto.randomUUID()
    const expiresAt = Date.now() + 15 * 60 * 1000
    const objectKey = `${input.workspaceId}/${assetId}/${input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const token = this.token(assetId, input.workspaceId, expiresAt)
    this.assets.set(assetId, { request: input, expiresAt, token })
    return { assetId, objectKey: publicMediaUrl(assetId, apiOrigin, this.signingSecret), uploadUrl: `${apiOrigin}/api/media/${assetId}/upload?token=${encodeURIComponent(token)}`, expiresAt: new Date(expiresAt).toISOString() }
  }

  async completeUpload(assetId: string, bytes: Buffer, uploadToken?: string, workspaceId?: string): Promise<void> {
    const asset = this.assets.get(assetId)
    if (!asset) throw new Error('Upload session not found')
    if (Date.now() > asset.expiresAt) throw new Error('Upload URL has expired')
    if (uploadToken) {
      const expected = Buffer.from(asset.token)
      const actual = Buffer.from(uploadToken)
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('Invalid upload signature')
    } else if (workspaceId !== asset.request.workspaceId) {
      throw new Error('Media asset does not belong to this workspace')
    }
    if (bytes.length !== asset.request.byteSize) throw new Error(`Uploaded bytes must equal the declared size of ${asset.request.byteSize}`)
    validateMediaBytes(asset.request.mimeType, bytes)
    const dimensions = inspectImageDimensions(asset.request.mimeType, bytes); const video = await inspectVideoMetadata(asset.request.mimeType, bytes)
    asset.bytes = bytes; asset.receivedBytes = bytes.length; asset.uploaded = true; asset.width = dimensions?.width ?? video?.width; asset.height = dimensions?.height ?? video?.height; asset.durationSeconds = video?.durationSeconds
  }

  async appendUploadChunk(assetId: string, chunk: Buffer, offset: number, total: number, uploadToken?: string, workspaceId?: string): Promise<UploadChunkResult> {
    const asset = this.assets.get(assetId); if (!asset) throw new Error('Upload session not found')
    if (total !== asset.request.byteSize || offset < 0 || offset !== (asset.receivedBytes ?? 0)) throw new Error('Invalid upload chunk range')
    if (asset.uploaded) throw new Error('Upload is already complete')
    if (uploadToken) { const expected = Buffer.from(asset.token); const actual = Buffer.from(uploadToken); if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('Invalid upload signature') } else if (workspaceId !== asset.request.workspaceId) throw new Error('Media asset does not belong to this workspace')
    if (offset + chunk.length > total) throw new Error('Upload chunk exceeds declared size')
    asset.bytes = Buffer.concat([asset.bytes ?? Buffer.alloc(0), chunk]); asset.receivedBytes = offset + chunk.length; asset.uploaded = asset.receivedBytes === total
    if (asset.uploaded) { validateMediaBytes(asset.request.mimeType, asset.bytes); const dimensions = inspectImageDimensions(asset.request.mimeType, asset.bytes); const video = await inspectVideoMetadata(asset.request.mimeType, asset.bytes); asset.width = dimensions?.width ?? video?.width; asset.height = dimensions?.height ?? video?.height; asset.durationSeconds = video?.durationSeconds }
    return { receivedBytes: asset.receivedBytes, complete: asset.uploaded }
  }

  async get(assetId: string): Promise<{ request: SignedUploadRequest; bytes?: Buffer } | null> { const asset = this.assets.get(assetId); return asset ? { request: asset.request, bytes: asset.uploaded ? asset.bytes : undefined } : null }

  async getPublic(assetId: string, token: string): Promise<{ mimeType: string; bytes: Buffer } | null> { const asset = this.assets.get(assetId); return asset?.uploaded && verifyPublicToken(assetId, token, this.signingSecret) && asset.bytes ? { mimeType: asset.request.mimeType, bytes: asset.bytes } : null }

  async list(workspaceId: string): Promise<MediaSummary[]> {
    return [...this.assets.entries()].filter(([, asset]) => asset.request.workspaceId === workspaceId).map(([assetId, asset]) => ({ assetId, fileName: asset.request.fileName, mimeType: asset.request.mimeType, byteSize: asset.request.byteSize, uploaded: Boolean(asset.uploaded) }))
  }

  async delete(workspaceId: string, assetId: string): Promise<boolean> {
    const asset = this.assets.get(assetId)
    if (!asset || asset.request.workspaceId !== workspaceId) return false
    return this.assets.delete(assetId)
  }
}

/** Durable filesystem-backed object storage for a mounted volume or local development. */
export class FileMediaStore implements MediaStore {
  private readonly signingSecret: string
  private readonly metadataDir: string
  private readonly objectDir: string

  constructor(private readonly rootDir = process.env.MEDIA_STORAGE_PATH ?? './.data/media', signingSecret = process.env.MEDIA_SIGNING_SECRET ?? process.env.AUTH_SECRET ?? 'local-media-signing-secret') {
    this.signingSecret = signingSecret
    this.metadataDir = join(rootDir, 'metadata')
    this.objectDir = join(rootDir, 'objects')
  }

  private token(assetId: string, workspaceId: string, expiresAt: number): string {
    const payload = `${assetId}.${workspaceId}.${expiresAt}`
    return `${payload}.${createHmac('sha256', this.signingSecret).update(payload).digest('base64url')}`
  }

  private metadataPath(assetId: string): string { return join(this.metadataDir, `${assetId}.json`) }
  private objectPath(assetId: string): string { return join(this.objectDir, assetId) }

  private async prepare(): Promise<void> { await mkdir(this.metadataDir, { recursive: true }); await mkdir(this.objectDir, { recursive: true }) }

  private async readMetadata(assetId: string): Promise<UploadAsset | null> {
    try { return JSON.parse(await readFile(this.metadataPath(assetId), 'utf8')) as UploadAsset } catch { return null }
  }

  async createSignedUpload(input: SignedUploadRequest, apiOrigin: string): Promise<SignedUpload> {
    validateUpload(input); await this.prepare()
    const assetId = crypto.randomUUID(); const expiresAt = Date.now() + 15 * 60 * 1000
    const objectKey = `${input.workspaceId}/${assetId}/${input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const token = this.token(assetId, input.workspaceId, expiresAt)
    await writeFile(this.metadataPath(assetId), JSON.stringify({ request: input, expiresAt, token }), 'utf8')
    return { assetId, objectKey: publicMediaUrl(assetId, apiOrigin, this.signingSecret), uploadUrl: `${apiOrigin}/api/media/${assetId}/upload?token=${encodeURIComponent(token)}`, expiresAt: new Date(expiresAt).toISOString() }
  }

  async completeUpload(assetId: string, bytes: Buffer, uploadToken?: string, workspaceId?: string): Promise<void> {
    const asset = await this.readMetadata(assetId); if (!asset) throw new Error('Upload session not found')
    if (Date.now() > asset.expiresAt) throw new Error('Upload URL has expired')
    if (uploadToken) { const expected = Buffer.from(asset.token); const actual = Buffer.from(uploadToken); if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('Invalid upload signature') }
    else if (workspaceId !== asset.request.workspaceId) throw new Error('Media asset does not belong to this workspace')
    if (bytes.length !== asset.request.byteSize) throw new Error(`Uploaded bytes must equal the declared size of ${asset.request.byteSize}`)
    validateMediaBytes(asset.request.mimeType, bytes); const dimensions = inspectImageDimensions(asset.request.mimeType, bytes); const video = await inspectVideoMetadata(asset.request.mimeType, bytes); await this.prepare(); await writeFile(this.objectPath(assetId), bytes); await writeFile(this.metadataPath(assetId), JSON.stringify({ ...asset, bytes: undefined, receivedBytes: bytes.length, uploaded: true, width: dimensions?.width ?? video?.width, height: dimensions?.height ?? video?.height, durationSeconds: video?.durationSeconds }), 'utf8')
  }

  async appendUploadChunk(assetId: string, chunk: Buffer, offset: number, total: number, uploadToken?: string, workspaceId?: string): Promise<UploadChunkResult> {
    const asset = await this.readMetadata(assetId); if (!asset) throw new Error('Upload session not found')
    if (Date.now() > asset.expiresAt) throw new Error('Upload URL has expired')
    if (total !== asset.request.byteSize || offset < 0 || offset !== (asset.receivedBytes ?? 0)) throw new Error('Invalid upload chunk range')
    if (asset.uploaded) throw new Error('Upload is already complete')
    if (uploadToken) { const expected = Buffer.from(asset.token); const actual = Buffer.from(uploadToken); if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('Invalid upload signature') } else if (workspaceId !== asset.request.workspaceId) throw new Error('Media asset does not belong to this workspace')
    if (offset + chunk.length > total) throw new Error('Upload chunk exceeds declared size')
    await this.prepare(); const handle = await open(this.objectPath(assetId), offset === 0 ? 'w' : 'r+'); try { await handle.write(chunk, 0, chunk.length, offset) } finally { await handle.close() }
    const receivedBytes = offset + chunk.length; const uploaded = receivedBytes === total
    if (uploaded) { const bytes = await readFile(this.objectPath(assetId)); validateMediaBytes(asset.request.mimeType, bytes); const dimensions = inspectImageDimensions(asset.request.mimeType, bytes); const video = await inspectVideoMetadata(asset.request.mimeType, bytes); asset.width = dimensions?.width ?? video?.width; asset.height = dimensions?.height ?? video?.height; asset.durationSeconds = video?.durationSeconds }
    await writeFile(this.metadataPath(assetId), JSON.stringify({ ...asset, bytes: undefined, receivedBytes, uploaded }), 'utf8')
    return { receivedBytes, complete: uploaded }
  }

  async get(assetId: string): Promise<{ request: SignedUploadRequest; bytes?: Buffer } | null> {
    const asset = await this.readMetadata(assetId); if (!asset) return null
    if (!asset.uploaded) return { request: asset.request }
    try { return { request: asset.request, bytes: await readFile(this.objectPath(assetId)) } } catch { return { request: asset.request } }
  }

  async getPublic(assetId: string, token: string): Promise<{ mimeType: string; bytes: Buffer } | null> {
    const asset = await this.readMetadata(assetId); if (!asset?.uploaded || !verifyPublicToken(assetId, token, this.signingSecret)) return null
    try { return { mimeType: asset.request.mimeType, bytes: await readFile(this.objectPath(assetId)) } } catch { return null }
  }

  async list(workspaceId: string): Promise<MediaSummary[]> {
    await this.prepare(); const files = await readdir(this.metadataDir); const summaries: MediaSummary[] = []
    for (const file of files.filter((item) => item.endsWith('.json'))) { const asset = await this.readMetadata(file.slice(0, -5)); if (asset?.request.workspaceId === workspaceId) summaries.push({ assetId: file.slice(0, -5), fileName: asset.request.fileName, mimeType: asset.request.mimeType, byteSize: asset.request.byteSize, uploaded: Boolean(asset.uploaded) }) }
    return summaries
  }

  async delete(workspaceId: string, assetId: string): Promise<boolean> {
    const asset = await this.readMetadata(assetId); if (!asset || asset.request.workspaceId !== workspaceId) return false
    await Promise.all([rm(this.metadataPath(assetId), { force: true }), rm(this.objectPath(assetId), { force: true })]); return true
  }
}

export class PostgresMediaStore implements MediaStore {
  private readonly signingSecret: string

  constructor(private readonly pool: Pool, signingSecret = process.env.MEDIA_SIGNING_SECRET ?? process.env.AUTH_SECRET ?? 'local-media-signing-secret') {
    this.signingSecret = signingSecret
  }

  private token(assetId: string, workspaceId: string, expiresAt: number): string {
    const payload = `${assetId}.${workspaceId}.${expiresAt}`
    return `${payload}.${createHmac('sha256', this.signingSecret).update(payload).digest('base64url')}`
  }

  async createSignedUpload(input: SignedUploadRequest, apiOrigin: string): Promise<SignedUpload> {
    validateUpload(input)
    const assetId = crypto.randomUUID()
    const expiresAt = Date.now() + 15 * 60 * 1000
    const objectKey = `${input.workspaceId}/${assetId}/${input.fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const token = this.token(assetId, input.workspaceId, expiresAt)
    const kind = input.mimeType.startsWith('video/') ? 'video' : 'image'
    await this.pool.query(
      `insert into media_asset (id, workspace_id, storage_key, file_name, mime_type, byte_size, kind, upload_expires_at, upload_token_hash)
       values ($1, $2, $3, $4, $5, $6, $7, $8, encode(digest($9, 'sha256'), 'hex'))`,
      [assetId, input.workspaceId, publicMediaUrl(assetId, apiOrigin, this.signingSecret), input.fileName, input.mimeType, input.byteSize, kind, new Date(expiresAt).toISOString(), token],
    )
    return { assetId, objectKey: publicMediaUrl(assetId, apiOrigin, this.signingSecret), uploadUrl: `${apiOrigin}/api/media/${assetId}/upload?token=${encodeURIComponent(token)}`, expiresAt: new Date(expiresAt).toISOString() }
  }

  async completeUpload(assetId: string, bytes: Buffer, uploadToken?: string, workspaceId?: string): Promise<void> {
    const result = await this.pool.query('select id, workspace_id, mime_type, byte_size, upload_expires_at, upload_token_hash from media_asset where id = $1', [assetId])
    const asset = result.rows[0]
    if (!asset) throw new Error('Upload session not found')
    if (Date.parse(asset.upload_expires_at) <= Date.now()) throw new Error('Upload URL has expired')
    if (uploadToken) {
      const expected = Buffer.from(createHash('sha256').update(uploadToken).digest('hex'))
      const actual = Buffer.from(String(asset.upload_token_hash))
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('Invalid upload signature')
    } else if (workspaceId !== asset.workspace_id) {
      throw new Error('Media asset does not belong to this workspace')
    }
    if (bytes.length !== Number(asset.byte_size)) throw new Error(`Uploaded bytes must equal the declared size of ${asset.byte_size}`)
    validateMediaBytes(asset.mime_type, bytes)
    const dimensions = inspectImageDimensions(asset.mime_type, bytes); const video = await inspectVideoMetadata(asset.mime_type, bytes)
    await this.pool.query('update media_asset set bytes_data = $2, width = $3, height = $4, duration_seconds = $5, uploaded_at = now() where id = $1', [assetId, bytes, dimensions?.width ?? video?.width ?? null, dimensions?.height ?? video?.height ?? null, video?.durationSeconds ?? null])
  }

  async appendUploadChunk(assetId: string, chunk: Buffer, offset: number, total: number, uploadToken?: string, workspaceId?: string): Promise<UploadChunkResult> {
    const result = await this.pool.query('select workspace_id, mime_type, byte_size, upload_expires_at, upload_token_hash, uploaded_at, coalesce(octet_length(bytes_data), 0) as received_bytes from media_asset where id = $1', [assetId]); const asset = result.rows[0]
    if (!asset) throw new Error('Upload session not found'); if (Date.parse(asset.upload_expires_at) <= Date.now()) throw new Error('Upload URL has expired')
    if (total !== Number(asset.byte_size) || offset !== Number(asset.received_bytes)) throw new Error('Invalid upload chunk range'); if (asset.uploaded_at) throw new Error('Upload is already complete')
    if (uploadToken) { const expected = Buffer.from(createHash('sha256').update(uploadToken).digest('hex')); const actual = Buffer.from(String(asset.upload_token_hash)); if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new Error('Invalid upload signature') } else if (workspaceId !== asset.workspace_id) throw new Error('Media asset does not belong to this workspace')
    if (offset + chunk.length > total) throw new Error('Upload chunk exceeds declared size')
    const receivedBytes = offset + chunk.length; const updated = await this.pool.query(`update media_asset set bytes_data = coalesce(bytes_data, decode('', 'hex')) || $2 where id = $1 returning bytes_data`, [assetId, chunk])
    if (receivedBytes === total) { const bytes = updated.rows[0].bytes_data as Buffer; validateMediaBytes(asset.mime_type, bytes); const dimensions = inspectImageDimensions(asset.mime_type, bytes); const video = await inspectVideoMetadata(asset.mime_type, bytes); await this.pool.query('update media_asset set width = $2, height = $3, duration_seconds = $4, uploaded_at = now() where id = $1', [assetId, dimensions?.width ?? video?.width ?? null, dimensions?.height ?? video?.height ?? null, video?.durationSeconds ?? null]) }
    return { receivedBytes, complete: receivedBytes === total }
  }

  async get(assetId: string): Promise<{ request: SignedUploadRequest; bytes?: Buffer } | null> {
    const result = await this.pool.query('select file_name, workspace_id, mime_type, byte_size, bytes_data from media_asset where id = $1', [assetId])
    const row = result.rows[0]
    return row ? { request: { workspaceId: row.workspace_id, fileName: row.file_name, mimeType: row.mime_type, byteSize: Number(row.byte_size) }, bytes: row.bytes_data ?? undefined } : null
  }

  async getPublic(assetId: string, token: string): Promise<{ mimeType: string; bytes: Buffer } | null> {
    if (!verifyPublicToken(assetId, token, this.signingSecret)) return null
    const result = await this.pool.query('select mime_type, bytes_data, uploaded_at from media_asset where id = $1', [assetId]); const row = result.rows[0]
    return row?.uploaded_at && row.bytes_data ? { mimeType: row.mime_type, bytes: row.bytes_data as Buffer } : null
  }

  async list(workspaceId: string): Promise<MediaSummary[]> {
    const result = await this.pool.query('select id, file_name, mime_type, byte_size, uploaded_at from media_asset where workspace_id = $1 order by created_at desc', [workspaceId])
    return result.rows.map((row) => ({ assetId: row.id, fileName: row.file_name, mimeType: row.mime_type, byteSize: Number(row.byte_size), uploaded: Boolean(row.uploaded_at) }))
  }

  async delete(workspaceId: string, assetId: string): Promise<boolean> {
    const result = await this.pool.query('delete from media_asset where id = $1 and workspace_id = $2', [assetId, workspaceId])
    return (result.rowCount ?? 0) > 0
  }
}

export { S3MediaStore } from './s3.js'
