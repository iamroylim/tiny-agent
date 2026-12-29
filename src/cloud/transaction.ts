import type { Pool, PoolClient } from 'pg'

export async function transaction<T>(db: Pool, work: (tx: PoolClient) => Promise<T>) {
  const tx = await db.connect()
  try {
    await tx.query('BEGIN')
    const result = await work(tx)
    await tx.query('COMMIT')
    return result
  } catch (error) {
    await tx.query('ROLLBACK')
    throw error
  } finally { tx.release() }
}
