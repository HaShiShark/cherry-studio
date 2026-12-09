import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    })
  }
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

import { application } from '@application'

import {
  armUpdateInstallExitWatchdog,
  DEFAULT_UPDATE_INSTALL_EXIT_TIMEOUT_MS,
  disarmUpdateInstallExitWatchdog,
  updateInstallExitTimeoutMs,
  WINDOWS_UPDATE_INSTALL_EXIT_TIMEOUT_MS
} from '../updateInstallExitWatchdog'

describe('updateInstallExitWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    disarmUpdateInstallExitWatchdog()
  })

  afterEach(() => {
    disarmUpdateInstallExitWatchdog()
    vi.useRealTimers()
  })

  it('uses an 8s deadline on win32 and a 20s deadline on other platforms', () => {
    expect(WINDOWS_UPDATE_INSTALL_EXIT_TIMEOUT_MS).toBe(8_000)
    expect(DEFAULT_UPDATE_INSTALL_EXIT_TIMEOUT_MS).toBe(20_000)
    expect(updateInstallExitTimeoutMs('win32')).toBe(8_000)
    expect(updateInstallExitTimeoutMs('darwin')).toBe(20_000)
    expect(updateInstallExitTimeoutMs('linux')).toBe(20_000)
  })

  it('forces application.forceExit(0) once the watchdog expires', () => {
    armUpdateInstallExitWatchdog({ timeoutMs: WINDOWS_UPDATE_INSTALL_EXIT_TIMEOUT_MS })

    vi.advanceTimersByTime(WINDOWS_UPDATE_INSTALL_EXIT_TIMEOUT_MS - 1)
    expect(application.forceExit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(application.forceExit).toHaveBeenCalledTimes(1)
    expect(application.forceExit).toHaveBeenCalledWith(0)
  })

  it('prevents application.forceExit(0) when disarmed before expiry', () => {
    armUpdateInstallExitWatchdog({ timeoutMs: 1_000 })
    vi.advanceTimersByTime(500)
    disarmUpdateInstallExitWatchdog()
    vi.advanceTimersByTime(5_000)

    expect(application.forceExit).not.toHaveBeenCalled()
  })

  it('replaces any prior timer when re-armed', () => {
    armUpdateInstallExitWatchdog({ timeoutMs: 1_000 })
    vi.advanceTimersByTime(800)
    armUpdateInstallExitWatchdog({ timeoutMs: 1_000 })
    vi.advanceTimersByTime(300)

    expect(application.forceExit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(700)
    expect(application.forceExit).toHaveBeenCalledTimes(1)
  })
})
