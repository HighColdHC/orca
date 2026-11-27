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
  vi.restoreAllMocks()
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

async function idleCodex(prefix: string) {
  vi.useFakeTimers()
  const db = createDatabase(prefix)
  const harness = await createRuntime(db)
  await driveToLiveIdle(harness.runtime)
  return { db, ...harness, run: createBoundRun(db, prefix) }
}

const enters = (write: ReturnType<typeof vi.fn>) =>
  write.mock.calls.filter(([, data]) => data === '\r').length

/** Codex's composer as painted: bold prompt glyph, `rows` below it indented, footer under them. */
function paintCodexComposer(
  runtime: Awaited<ReturnType<typeof idleCodex>>['runtime'],
  rows: readonly string[],
  sequence: number
): void {
  runtime.onPtyData(
    PTY_ID,
    `\x1b[H\x1b[2J\x1b[1m\u203a\x1b[0m ${rows.join('\r\n  ')}\x1b7\r\n\r\n  gpt-5.4 high \u00b7 ~/repo\x1b8`,
    sequence
  )
}

// Windows Codex can keep a notice's Enter as a newline: the notice then sits in its composer.
it('presses Enter on an earlier notice still in the composer, even wrapped, instead of typing another', async () => {
  const { db, runtime, write, run } = await idleCodex('orca-notice-held-')
  // Codex wraps the notice onto two rows and here ignores every Enter.
  let sequence = 10
  write.mockImplementation((_ptyId: string, data: string) => {
    if (isMailboxPointer(data)) {
      const notice = data.trim()
      const wrapAt = notice.indexOf(' check')
      paintCodexComposer(runtime, [notice.slice(0, wrapAt), notice.slice(wrapAt + 1)], sequence++)
    }
    return true
  })
  try {
    insertDirectRunMessage(db, run.id, 'First')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    await vi.advanceTimersByTimeAsync(10_000)
    // The notice's Enter and one retry while the composer still held it.
    expect([pointerCount(write), enters(write)]).toEqual([1, 2])

    insertDirectRunMessage(db, run.id, 'Second')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    // Past the 10-minute hold on any typed draft.
    await vi.advanceTimersByTimeAsync(11 * 60_000)
    expect(pointerCount(write)).toBe(1)
    expect(enters(write)).toBeGreaterThan(2)
  } finally {
    db.close()
  }
})

it('types no notice when someone starts typing while the composer is read', async () => {
  const { db, runtime, write, run } = await idleCodex('orca-notice-typed-during-read-')
  let finishRead: (composer: undefined) => void = () => {}
  // The prototype method this runtime reads its composer with.
  vi.spyOn(Object.getPrototypeOf(runtime), 'readMailNoticeComposer').mockImplementationOnce(
    () => new Promise((resolve) => (finishRead = resolve))
  )
  try {
    insertDirectRunMessage(db, run.id, 'During a read')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    await vi.advanceTimersByTimeAsync(0)
    // The read saw an empty composer; by the time it returns, a person has typed into it.
    runtime.terminalRunFacts.recordInput(PTY_ID, 'driving', 'd')
    paintCodexComposer(runtime, ['delete the old branch'], 10)
    await runtime.serializeMainTerminalBuffer(PTY_ID)
    finishRead(undefined)
    await vi.advanceTimersByTimeAsync(10_000)

    expect([pointerCount(write), enters(write)]).toEqual([0, 0])
  } finally {
    db.close()
  }
})

it('types no notice while the screen cannot be read, and delivers once it can', async () => {
  const { db, runtime, write, run } = await idleCodex('orca-notice-unreadable-')
  // The prototype method this runtime reads its composer with.
  const readComposer = vi
    .spyOn(Object.getPrototypeOf(runtime), 'readMailNoticeComposer')
    .mockResolvedValue(null)
  try {
    insertDirectRunMessage(db, run.id, 'Unreadable')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pointerCount(write)).toBe(0)

    readComposer.mockRestore()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(pointerCount(write)).toBe(1)
  } finally {
    db.close()
  }
})

it('delivers newer mail after an unconfirmed earlier notice on the same process', async () => {
  const { db, runtime, write, run } = await idleCodex('orca-notice-unconfirmed-')
  try {
    const earlier = insertDirectRunMessage(db, run.id, 'Earlier')
    const target = {
      ptyId: PTY_ID,
      processIncarnation: runtime.getTerminalProcessIncarnation(TERMINAL_HANDLE) ?? ''
    }
    // Its Enter was pressed but never confirmed, on the process still running.
    expect(db.stageMailboxPointerEnter([earlier.id], target)).toBe(true)
    expect(db.markMailboxPointerWriteAttempted([earlier.id], target)).toBe(true)
    expect(db.markMailboxPointerEnterAttempted([earlier.id], target)).toBe(true)

    insertDirectRunMessage(db, run.id, 'Newer')
    runtime.deliverPendingMessagesForHandle(TERMINAL_HANDLE)
    await vi.advanceTimersByTimeAsync(5_000)

    expect(pointerCount(write)).toBe(1)
    expect(db.getMessageById(earlier.id)?.delivered_at).toEqual(expect.any(String))
  } finally {
    db.close()
  }
})
