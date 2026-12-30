import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { LoopState, TraceEvent } from '../core/runtime.ts'

export function openStore(root: string, base = join(homedir(), '.local', 'state', 'tiny-agent')) {
  const key = createHash('sha256').update(realpathSync(root)).digest('hex')
  const dir = join(base, key)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)

  // A separate connection holds the project lock across model calls and approval prompts.
  // Process exit releases the lock without leaving a stale pid file.
  const lock = new DatabaseSync(join(dir, 'writer.sqlite'))
  let db: DatabaseSync
  try {
    lock.exec('BEGIN IMMEDIATE')
    db = new DatabaseSync(join(dir, 'agent.sqlite'))
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY CHECK(id=1), note TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS trace (run_id TEXT NOT NULL, event TEXT NOT NULL);
    `)
  } catch (error) {
    lock.close()
    throw error
  }

  return {
    save(loopState: LoopState) {
      db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?)').run(loopState.id, JSON.stringify(loopState))
    },
    trace(id: string, event: TraceEvent) {
      try {
        db.prepare('INSERT INTO trace VALUES (?, ?)').run(id, JSON.stringify(event))
      } catch {
        process.stderr.write('Trace unavailable. Checkpoint is unaffected.\n')
      }
    },
    hasRun(id: string): boolean {
      return Boolean(db.prepare('SELECT 1 FROM runs WHERE id=?').get(id))
    },
    load(id: string): LoopState {
      const row = db.prepare('SELECT state FROM runs WHERE id=?').get(id)
      if (!row) throw new Error('Run not found in this project.')
      const parsed = JSON.parse(String(row.state)) as Partial<LoopState>
      if (!parsed || typeof parsed.id !== 'string' || typeof parsed.stepsUsed !== 'number' || !Array.isArray(parsed.toolHistory)) {
        throw new Error('Incompatible legacy CLI checkpoint format; start a new run.')
      }
      return parsed as LoopState
    },
    events(id: string): TraceEvent[] {
      return db.prepare('SELECT event FROM trace WHERE run_id=? ORDER BY rowid').all(id)
        .map(row => JSON.parse(String(row.event)))
    },
    memory() {
      return String(db.prepare('SELECT note FROM memory WHERE id=1').get()?.note ?? '')
    },
    remember(text: string) {
      if (text.length > 1000) throw new Error('Note exceeds 1000 characters.')
      if (text) db.prepare('INSERT OR REPLACE INTO memory VALUES (1, ?)').run(text)
      else db.exec('DELETE FROM memory')
    },
    close() {
      db.close()
      lock.close()
    },
  }
}
