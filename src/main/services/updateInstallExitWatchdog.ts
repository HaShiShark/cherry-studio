import { application } from '@application'
import { loggerService } from '@logger'

const logger = loggerService.withContext('UpdateInstallExitWatchdog')

export const WINDOWS_UPDATE_INSTALL_EXIT_TIMEOUT_MS = 8_000
export const DEFAULT_UPDATE_INSTALL_EXIT_TIMEOUT_MS = 20_000

let activeTimer: ReturnType<typeof setTimeout> | null = null

export function updateInstallExitTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? WINDOWS_UPDATE_INSTALL_EXIT_TIMEOUT_MS : DEFAULT_UPDATE_INSTALL_EXIT_TIMEOUT_MS
}

export function disarmUpdateInstallExitWatchdog(): void {
  if (activeTimer === null) return
  clearTimeout(activeTimer)
  activeTimer = null
}

/**
 * Forces a clean exit if Electron teardown stalls after `autoUpdater.quitAndInstall()`,
 * ensuring Windows NSIS updates finish closing ahead of the installer's force-kill deadline.
 */
export function armUpdateInstallExitWatchdog(options?: { timeoutMs?: number; onTimeout?: () => void }): void {
  disarmUpdateInstallExitWatchdog()
  const timeoutMs = options?.timeoutMs ?? updateInstallExitTimeoutMs()
  activeTimer = setTimeout(() => {
    activeTimer = null
    logger.warn(`AppUpdater quitAndInstall exit watchdog expired after ${timeoutMs}ms; forcing exit`)
    if (options?.onTimeout) {
      options.onTimeout()
      return
    }
    application.forceExit(0)
  }, timeoutMs)
  activeTimer.unref?.()
}
