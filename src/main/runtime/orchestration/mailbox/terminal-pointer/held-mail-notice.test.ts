import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createBoundRun,
  createDatabase,
  createRuntime,
  driveToLiveIdle,
  insertDirectRunMessage,
  isMailboxPointer,
  pointerCount,
  PTY_ID,
  temporaryDirectories,
  TERMINAL_HANDLE
} from './orchestration-mailbox-notification-test-harness'

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()), isPackaged: false },
  BrowserWindow: { fromId: vi.fn(() => null) },
  ipcMain: { on: vi.fn(), removeListener: vi.fn() },
  webContents: { fromId: vi.fn(() => null) }
}))

afterEach(() => {
  vi.useRealTimers()
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

// Windows Codex can keep a notice's Enter as a newline: the notice then sits in its composer.
it('types no notice over one still held in the composer, until the composer clears', async () => {
  vi.useFakeTimers()
  const db = createDatabase('orca-held-notice-')
  const { runtime, write } = await createRuntime(db)
  // Codex repaints its composer (bold prompt glyph, footer below) and here ignores every Enter.
  let sequence = 10
  const paintComposer = (draft: string) =>
    runtime.onPtyData(
      PTY_ID,
      `\x1b[H\x1b[2J\x1b[1m\u203a\x1b[0m ${draft}\x1b7\r\n\r\n  gpt-5.4 high \u00b7 ~/repo\x1b8\x1b]0;Codex done\x07`,
      sequence++
    )
  write.mockImplementation((_ptyId: string, data: string) => {
    if (isMailboxPointer(data)) {
      paintComposer(data.trim())
    }
    return true
  })
  const enters = () => write.mock.calls.filter(([, data]) => data === '\r').length
  try {
    const run = createBoundRun(db, 'Held notice')
    await driveToLiveIdle(runtime)
    insertDirectRunMessage(db, run.id, 'First')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(pointerCount(write)).toBe(1)
    // The notice's Enter and one retry while the composer still held it.
    expect(enters()).toBe(2)

    insertDirectRunMessage(db, run.id, 'Second')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    // Past the 10-minute cap of the hold on any typed draft: the notice's own hold remains.
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(pointerCount(write)).toBe(1)

    // Someone cleared the composer: the next delivery may type again.
    paintComposer('')
    await runtime.serializeMainTerminalBuffer(PTY_ID)
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(pointerCount(write)).toBe(2)
  } finally {
    db.close()
  }
})
