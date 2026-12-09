import fs from 'node:fs'
import path from 'node:path'

import { loggerService } from '@logger'

const logger = loggerService.withContext('DbService')

export const DEFAULT_MIGRATION_RESOURCE_RETRY_DELAYS_MS = [150, 350, 700, 1_500, 2_500] as const

const RETRYABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EBUSY'])

interface JournalEntry {
  tag?: unknown
}

interface MigrationJournal {
  entries?: unknown
}

export class MissingMigrationResourcesError extends Error {
  readonly migrationsFolder: string
  readonly missingPaths: string[]
  readonly attempts: number
  override readonly cause?: unknown

  constructor(
    message: string,
    options: {
      migrationsFolder: string
      missingPaths: string[]
      attempts: number
      cause?: unknown
    }
  ) {
    super(message)
    this.name = 'MissingMigrationResourcesError'
    this.migrationsFolder = options.migrationsFolder
    this.missingPaths = options.missingPaths
    this.attempts = options.attempts
    this.cause = options.cause
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

function isRetryableResourceError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true
  const code = getErrorCode(error)
  return code !== undefined && RETRYABLE_FS_CODES.has(code)
}

function probeMigrationResources(migrationsFolder: string): {
  missingPaths: string[]
  lastError: unknown
} {
  const journalPath = path.join(migrationsFolder, 'meta', '_journal.json')
  let journal: MigrationJournal
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as MigrationJournal
  } catch (error) {
    if (!isRetryableResourceError(error)) throw error
    return { missingPaths: [journalPath], lastError: error }
  }

  if (!Array.isArray(journal.entries)) {
    return {
      missingPaths: [journalPath],
      lastError: new SyntaxError('Migration journal entries missing or malformed')
    }
  }

  const missingPaths: string[] = []
  let lastError: unknown
  for (const entry of journal.entries as JournalEntry[]) {
    if (typeof entry?.tag !== 'string' || !entry.tag) {
      return {
        missingPaths: [journalPath],
        lastError: new SyntaxError('Migration journal entry has invalid tag')
      }
    }
    const sqlPath = path.join(migrationsFolder, `${entry.tag}.sql`)
    try {
      fs.readFileSync(sqlPath, 'utf8')
    } catch (error) {
      if (!isRetryableResourceError(error)) throw error
      missingPaths.push(sqlPath)
      lastError ??= error
    }
  }

  return { missingPaths, lastError }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Waits with bounded backoff for `_journal.json` and every referenced `.sql` migration
 * file to become readable before starting Drizzle migrations.
 */
export async function waitForMigrationResources(
  migrationsFolder: string,
  options?: { retryDelaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> }
): Promise<void> {
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_MIGRATION_RESOURCE_RETRY_DELAYS_MS
  const sleep = options?.sleep ?? defaultSleep
  const maxAttempts = retryDelaysMs.length + 1

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { missingPaths, lastError } = probeMigrationResources(migrationsFolder)
    if (missingPaths.length === 0) return

    if (attempt >= maxAttempts) {
      throw new MissingMigrationResourcesError(
        `Required database migration resources are missing or unreadable under ${migrationsFolder} after ${attempt} attempts`,
        { migrationsFolder, missingPaths, attempts: attempt, cause: lastError }
      )
    }

    const delayMs = retryDelaysMs[attempt - 1]
    logger.warn(
      `Migration resources not ready yet (attempt ${attempt}/${maxAttempts}, retrying in ${delayMs}ms): ${missingPaths.join(', ')}`
    )
    await sleep(delayMs)
  }
}
