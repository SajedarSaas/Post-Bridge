import { createHmac, timingSafeEqual } from 'node:crypto'
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { Pool } from 'pg'
import type { MediaStore, MediaSummary, SignedUpload, SignedUploadRequest } from './index.js'
import { inspectImageDimensions, inspectVideoMetadata, validateMediaBytes, validateUpload } from './index.js'

type S3Options = { bucket: string; region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean; signingSecret: string }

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

async function bodyBuffer(body: unknown): Promise<Buffer> {
  if (!body || typeof body !== 'object' || !('transformToByteArray' in body)) throw new Error('S3 object body was empty')
  return Buffer.from(await (body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray())
}

export class S3MediaStore implements MediaStore {
  private readonly client: S3Client

  constructor(private readonly pool: Pool, private readonly options: S3Options) {
    this.client = new S3Client({ region: options.region, endpoint: options.endpoint, forcePathStyle: options.forcePathStyle, credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey } })
  }

  private objectKey(workspaceId: string, assetId: string, fileName: string): string { return `${workspaceId}/${assetId}/${fileName.replace(/[^a-zA-Z0-9._-]/g, '_')}` }

  async createSignedUpload(input: SignedUploadRequest, apiOrigin: string): Promise<SignedUpload> {
    validateUpload(input)
    const assetId = crypto.randomUUID(); const expiresAt = Date.now() + 15 * 60 * 1000; const objectKey = this.objectKey(input.workspaceId, assetId, input.fileName)
    const uploadUrl = await getSignedUrl(this.client, new PutObjectCommand({ Bucket: this.options.bucket, Key: objectKey, ContentType: input.mimeType }), { expiresIn: 15 * 60 })
    const storageKey = publicMediaUrl(assetId, apiOrigin, this.options.signingSecret); const kind = input.mimeType.startsWith('video/') ? 'video' : 'image'
    await this.pool.query(`insert into media_asset (id, workspace_id, storage_key, object_key, file_name, mime_type, byte_size, kind, upload_expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [assetId, input.workspaceId, storageKey, objectKey, input.fileName, input.mimeType, input.byteSize, kind, new Date(expiresAt).toISOString()])
    return { assetId, objectKey: storageKey, uploadUrl, uploadMode: 'direct', expiresAt: new Date(expiresAt).toISOString() }
  }

  private async markUploaded(assetId: string, workspaceId: string, bytes: Buffer, contentType: string): Promise<void> {
    const result = await this.pool.query('select workspace_id, mime_type, byte_size, upload_expires_at from media_asset where id = $1', [assetId]); const asset = result.rows[0]
    if (!asset || asset.workspace_id !== workspaceId) throw new Error('Media asset does not belong to this workspace')
    if (Date.parse(asset.upload_expires_at) <= Date.now()) throw new Error('Upload URL has expired')
    if (bytes.length !== Number(asset.byte_size)) throw new Error(`Uploaded bytes must equal the declared size of ${asset.byte_size}`)
    if (contentType !== asset.mime_type) throw new Error('Uploaded content type does not match the declared media type')
    validateMediaBytes(asset.mime_type, bytes)
    const dimensions = inspectImageDimensions(asset.mime_type, bytes); const video = await inspectVideoMetadata(asset.mime_type, bytes)
    await this.pool.query('update media_asset set width = $3, height = $4, duration_seconds = $5, uploaded_at = now() where id = $1 and workspace_id = $2', [assetId, workspaceId, dimensions?.width ?? video?.width ?? null, dimensions?.height ?? video?.height ?? null, video?.durationSeconds ?? null])
  }

  async finalizeExternalUpload(assetId: string, workspaceId: string): Promise<void> {
    const result = await this.pool.query('select object_key, mime_type, byte_size from media_asset where id = $1 and workspace_id = $2', [assetId, workspaceId]); const asset = result.rows[0]
    if (!asset) throw new Error('Upload session not found')
    const head = await this.client.send(new HeadObjectCommand({ Bucket: this.options.bucket, Key: asset.object_key }))
    if (Number(head.ContentLength ?? -1) !== Number(asset.byte_size)) throw new Error('Uploaded object size does not match the declared size')
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: asset.object_key })); const bytes = await bodyBuffer(object.Body)
    await this.markUploaded(assetId, workspaceId, bytes, String(head.ContentType ?? asset.mime_type))
  }

  async completeUpload(assetId: string, bytes: Buffer, _uploadToken?: string, workspaceId?: string): Promise<void> {
    if (!workspaceId) throw new Error('Workspace is required for S3 uploads')
    const result = await this.pool.query('select object_key, mime_type from media_asset where id = $1 and workspace_id = $2', [assetId, workspaceId]); const asset = result.rows[0]
    if (!asset) throw new Error('Upload session not found')
    validateMediaBytes(asset.mime_type, bytes)
    await this.client.send(new PutObjectCommand({ Bucket: this.options.bucket, Key: asset.object_key, Body: bytes, ContentType: asset.mime_type, ContentLength: bytes.length }))
    await this.markUploaded(assetId, workspaceId, bytes, asset.mime_type)
  }

  async get(assetId: string): Promise<{ request: SignedUploadRequest; bytes?: Buffer } | null> {
    const result = await this.pool.query('select workspace_id, file_name, mime_type, byte_size, object_key, uploaded_at from media_asset where id = $1', [assetId]); const asset = result.rows[0]
    if (!asset) return null
    if (!asset.uploaded_at) return { request: { workspaceId: asset.workspace_id, fileName: asset.file_name, mimeType: asset.mime_type, byteSize: Number(asset.byte_size) } }
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: asset.object_key }))
    return { request: { workspaceId: asset.workspace_id, fileName: asset.file_name, mimeType: asset.mime_type, byteSize: Number(asset.byte_size) }, bytes: await bodyBuffer(object.Body) }
  }

  async getPublic(assetId: string, token: string): Promise<{ mimeType: string; bytes: Buffer } | null> {
    if (!verifyPublicToken(assetId, token, this.options.signingSecret)) return null
    const result = await this.pool.query('select mime_type, object_key, uploaded_at from media_asset where id = $1', [assetId]); const asset = result.rows[0]
    if (!asset?.uploaded_at) return null
    const object = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: asset.object_key }))
    return { mimeType: asset.mime_type, bytes: await bodyBuffer(object.Body) }
  }

  async list(workspaceId: string): Promise<MediaSummary[]> {
    const result = await this.pool.query('select id, file_name, mime_type, byte_size, uploaded_at from media_asset where workspace_id = $1 order by created_at desc', [workspaceId])
    return result.rows.map((row) => ({ assetId: row.id, fileName: row.file_name, mimeType: row.mime_type, byteSize: Number(row.byte_size), uploaded: Boolean(row.uploaded_at) }))
  }

  async delete(workspaceId: string, assetId: string): Promise<boolean> {
    const result = await this.pool.query('select object_key from media_asset where id = $1 and workspace_id = $2', [assetId, workspaceId]); const asset = result.rows[0]
    if (!asset) return false
    await this.client.send(new DeleteObjectCommand({ Bucket: this.options.bucket, Key: asset.object_key })); await this.pool.query('delete from media_asset where id = $1 and workspace_id = $2', [assetId, workspaceId]); return true
  }
}
