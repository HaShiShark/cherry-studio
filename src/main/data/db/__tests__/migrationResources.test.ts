import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'

import { MissingMigrationResourcesError, waitForMigrationResources } from '../migrationResources'

const REAL_MIGRATIONS = resolveMigrationsPath()

describe('waitForMigrationResources', () => {
  const tempDirs: string[] = []

  const makeTempDir = (prefix: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('resolves immediately without sleeping when _journal.json and all referenced SQL files exist', async () => {
    const sleep = vi.fn(async () => undefined)
    await waitForMigrationResources(REAL_MIGRATIONS, { sleep })
    expect(sleep).not.toHaveBeenCalled()
  })

  it('recovers when _journal.json or a listed .sql file finishes flushing during retries', async () => {
    const dir = makeTempDir('migration-retry-')
    const sleep = vi.fn(async (ms: number) => {
      if (sleep.mock.calls.length === 1) {
        mkdirSync(path.join(dir, 'meta'), { recursive: true })
        writeFileSync(
          path.join(dir, 'meta', '_journal.json'),
          JSON.stringify({ dialect: 'sqlite', entries: [{ idx: 0, tag: '0000_init', version: '6', when: 1 }] })
        )
        return
      }
      if (sleep.mock.calls.length === 2) {
        expect(ms).toBe(20)
        writeFileSync(path.join(dir, '0000_init.sql'), 'CREATE TABLE example (id INTEGER PRIMARY KEY);')
      }
    })

    await waitForMigrationResources(dir, { retryDelaysMs: [10, 20, 30], sleep })
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('throws MissingMigrationResourcesError with missing paths after exhausting retries', async () => {
    const dir = makeTempDir('migration-missing-')
    mkdirSync(path.join(dir, 'meta'), { recursive: true })
    writeFileSync(
      path.join(dir, 'meta', '_journal.json'),
      JSON.stringify({ dialect: 'sqlite', entries: [{ idx: 0, tag: '0000_missing', version: '6', when: 1 }] })
    )
    const sleep = vi.fn(async () => undefined)

    await expect(waitForMigrationResources(dir, { retryDelaysMs: [5, 5], sleep })).rejects.toSatisfy(
      (error: unknown) => {
        expect(error).toBeInstanceOf(MissingMigrationResourcesError)
        const missingError = error as MissingMigrationResourcesError
        expect(missingError.migrationsFolder).toBe(dir)
        expect(missingError.attempts).toBe(3)
        expect(missingError.missingPaths).toEqual([path.join(dir, '0000_missing.sql')])
        return true
      }
    )
    expect(sleep).toHaveBeenCalledTimes(2)
  })
})

describe('migration readiness vs genuine SQL errors', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0042_agent_history_artifacts_and_mcp' })

  it('fails immediately without retrying when migration files are readable but SQL execution fails', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'migration-sql-fail-'))
    try {
      cpSync(REAL_MIGRATIONS, dir, { recursive: true })
      const journalPath = path.join(dir, 'meta', '_journal.json')
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
      const prev = journal.entries.at(-1)
      const brokenTag = '9999_broken_sql'
      journal.entries.push({ ...prev, idx: prev.idx + 1, tag: brokenTag, when: prev.when + 1 })
      writeFileSync(journalPath, JSON.stringify(journal))
      writeFileSync(path.join(dir, `${brokenTag}.sql`), 'THIS IS INVALID SQL SYNTAX;')

      await waitForMigrationResources(dir)
      expect(() => applyMigrations(drizzle(dbh.sqlite), dir)).toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
