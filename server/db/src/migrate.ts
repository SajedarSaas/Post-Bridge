import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Pool } from 'pg'

/** Apply numbered SQL migrations exactly once, in lexical order. */
export async function runMigrations(pool: Pool, directory = fileURLToPath(new URL('../migrations/', import.meta.url))): Promise<void> {
  await pool.query(`create table if not exists schema_migration (name text primary key, applied_at timestamptz not null default now())`)
  if (!existsSync(directory)) return
  const files = (await readdir(directory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort()
  for (const name of files) {
    const applied = await pool.query('select 1 from schema_migration where name = $1', [name])
    if (applied.rowCount) continue
    const sql = await readFile(join(directory, name), 'utf8')
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query(sql)
      await client.query('insert into schema_migration (name) values ($1)', [name])
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw new Error(`Migration ${name} failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      client.release()
    }
  }
}
