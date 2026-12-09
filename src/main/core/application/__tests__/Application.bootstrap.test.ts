import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { resolveMigrationsPath } from '@test-helpers/db/internal/migrationsPath'
import Database from 'better-sqlite3'
import { app, type BrowserWindow, dialog } from 'electron'
import { expect, it, vi } from 'vitest'

import { BaseService, LifecycleManager, ServiceContainer } from '@main/core/lifecycle'
import { buildPathRegistry } from '@main/core/paths/pathRegistry'
import * as nativeWindow from '@main/core/window/nativeWindow'
import { onDatabaseUpgradeStarted } from '@main/data/db/databaseUpgrade'
import { DbService } from '@main/data/db/DbService'
import { DEFAULT_MIGRATION_RESOURCE_RETRY_DELAYS_MS } from '@main/data/db/migrationResources'
import type { DbType } from '@main/data/db/types'
import { t } from '@main/i18n'
import { watchDatabaseUpgradeWindow } from '@main/services/databaseUpgradeWindow'
import { DATABASE_UPGRADE_COMPLETED_CHANNEL } from '@shared/types/databaseUpgrade'

import { Application } from '../Application'

vi.unmock('@application')
vi.unmock('@main/data/db/DbService')

const fixture = setupTestDatabase({ beforeMigration: '0042_agent_history_artifacts_and_mcp', wal: true })

function isPrevented(events: EventEmitter, name: 'before-quit' | 'close'): boolean {
  const event = new Event(name, { cancelable: true })
  events.emit(name, event)
  return event.defaultPrevented
}

it.for(['quick', 'loading', 'painted'] as const)(
  'protects the real worker and presents only an ongoing upgrade (%s)',
  async (stage, { onTestFinished }) => {
    const folder = mkdtempSync(join(tmpdir(), 'startup-feedback-'))
    const file = join(folder, 'user.sqlite')
    await fixture.sqlite.backup(file)
    const writer = new Database(file)
    writer.exec('BEGIN IMMEDIATE')
    const application = Application.getInstance()
    const paths = Object.create(buildPathRegistry(), {
      'app.database.file': { value: file },
      'app.database.migrations': { value: resolveMigrationsPath() }
    })
    application.__setPathMapForTesting(paths)
    const signals = vi.spyOn(process, 'on')
    const appEvents = new EventEmitter()
    vi.spyOn(app, 'on').mockImplementation((name, listener) => {
      appEvents.on(name, listener)
      return app
    })
    const panel = Object.assign(new EventEmitter(), {
      isDestroyed: () => destroyed,
      destroy: () => {
        destroyed = true
      },
      show: () => {
        visible = true
      },
      webContents: { send: vi.fn() }
    })
    let visible = false
    let destroyed = false
    const create = vi.spyOn(nativeWindow, 'createNativeWindow').mockReturnValue(panel as unknown as BrowserWindow)
    vi.spyOn(nativeWindow, 'loadWindowEntry').mockResolvedValue(undefined)
    const started = Promise.withResolvers<void>()
    const subscription = onDatabaseUpgradeStarted(() => started.resolve())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      writer.close()
      const db = application.get('DbService').getDb() as DbType & { $client: Database.Database }
      db.$client.close()
      subscription.dispose()
      for (const [event, handler] of signals.mock.calls) {
        if (event === 'SIGINT' || event === 'SIGTERM') process.off(event, handler)
      }
      vi.useRealTimers()
      vi.restoreAllMocks()
      LifecycleManager.reset()
      ServiceContainer.reset()
      BaseService.resetInstances()
      Reflect.set(Application, 'instance', null)
      rmSync(folder, { recursive: true, force: true })
    })

    application.registerAll([DbService])
    const boot = application.bootstrap(watchDatabaseUpgradeWindow)
    await Promise.race([
      started.promise,
      boot.then(() => {
        throw new Error('Expected a pending database upgrade')
      })
    ])
    expect(isPrevented(appEvents, 'before-quit')).toBe(true)
    expect(application.isQuitting).toBe(false)
    await vi.advanceTimersByTimeAsync(999)
    expect(create).not.toHaveBeenCalled()

    if (stage !== 'quick') {
      await vi.advanceTimersByTimeAsync(1)
      expect(isPrevented(panel, 'close')).toBe(true)
      expect(application.startupPanel).toBeUndefined()
      if (stage === 'painted') {
        panel.emit('ready-to-show')
        await vi.advanceTimersByTimeAsync(0)
        expect(visible).toBe(true)
      }
    }
    writer.exec('ROLLBACK')
    await boot
    await vi.advanceTimersByTimeAsync(1000)
    if (stage === 'quick') expect(create).not.toHaveBeenCalled()
    if (stage === 'loading') {
      panel.emit('ready-to-show')
      expect(destroyed).toBe(true)
      expect(visible).toBe(false)
    }
    if (stage === 'painted') {
      expect(application.startupPanel).toBe(panel)
      expect(panel.webContents.send).toHaveBeenCalledWith(DATABASE_UPGRADE_COMPLETED_CHANNEL)
      expect(isPrevented(panel, 'close')).toBe(false)
      application.dismissStartupPanel()
      expect(destroyed).toBe(true)
    }
    expect(isPrevented(appEvents, 'before-quit')).toBe(false)
  }
)

it.for([
  { response: 0, action: 'exit' },
  { response: 1, action: 'restart' }
] as const)(
  'shows localized incomplete-installation guidance ($action) and preserves the SQLite file when migration resources stay missing',
  async ({ response }, { onTestFinished }) => {
    const folder = mkdtempSync(join(tmpdir(), 'missing-migrations-boot-'))
    const file = join(folder, 'user.sqlite')
    await fixture.sqlite.backup(file)
    const initialStat = statSync(file)
    const checkDb = new Database(file, { readonly: true })
    const beforeCount = (
      checkDb.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get() as { count: number }
    ).count
    checkDb.close()

    const application = Application.getInstance()
    const missingMigrationsFolder = join(folder, 'missing-migrations')
    const paths = Object.create(buildPathRegistry(), {
      'app.database.file': { value: file },
      'app.database.migrations': { value: missingMigrationsFolder }
    })
    application.__setPathMapForTesting(paths)

    const signals = vi.spyOn(process, 'on')
    vi.spyOn(app, 'whenReady').mockResolvedValue(undefined)
    vi.spyOn(app, 'getLocale').mockReturnValue('zh-CN')
    const showMessageBox = vi.spyOn(dialog, 'showMessageBox').mockResolvedValue({ response, checkboxChecked: false })
    const relaunch = vi.spyOn(application, 'relaunch').mockImplementation(() => undefined)
    const forceExit = vi.spyOn(application, 'forceExit').mockImplementation(() => undefined)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    onTestFinished(() => {
      try {
        const db = application.get('DbService').getDb() as DbType & { $client: Database.Database }
        db.$client.close()
      } catch {
        // DbService failed before registering a client or was already disposed
      }
      for (const [event, handler] of signals.mock.calls) {
        if (event === 'SIGINT' || event === 'SIGTERM') process.off(event, handler)
      }
      vi.useRealTimers()
      vi.restoreAllMocks()
      LifecycleManager.reset()
      ServiceContainer.reset()
      BaseService.resetInstances()
      Reflect.set(Application, 'instance', null)
      rmSync(folder, { recursive: true, force: true })
    })

    application.registerAll([DbService])
    const boot = application.bootstrap()
    const totalDelay = DEFAULT_MIGRATION_RESOURCE_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0)
    await vi.advanceTimersByTimeAsync(totalDelay + 10)
    await boot

    expect(showMessageBox).toHaveBeenCalledWith({
      type: 'error',
      title: t('startup.missing_migration_resources.title', undefined, 'zh-CN'),
      message: t('startup.missing_migration_resources.message', undefined, 'zh-CN'),
      detail: t('startup.missing_migration_resources.detail', undefined, 'zh-CN'),
      buttons: [t('appMenu.quit', undefined, 'zh-CN'), t('startup.restart', undefined, 'zh-CN')],
      defaultId: 1,
      cancelId: 0
    })
    if (response === 0) {
      expect(forceExit).toHaveBeenCalledWith(1)
      expect(relaunch).not.toHaveBeenCalled()
    } else {
      expect(relaunch).toHaveBeenCalledTimes(1)
      expect(forceExit).not.toHaveBeenCalled()
    }

    const verifyDb = new Database(file, { readonly: true })
    const afterCount = (
      verifyDb.prepare('SELECT count(*) AS count FROM __drizzle_migrations').get() as { count: number }
    ).count
    verifyDb.close()
    expect(afterCount).toBe(beforeCount)
    expect(statSync(file).size).toBe(initialStat.size)
  }
)
