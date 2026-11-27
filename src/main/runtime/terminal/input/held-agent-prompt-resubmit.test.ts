import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentPromptActivity } from './agent-prompt-submission-verification'
import {
  confirmHeldAgentPromptSubmit,
  type HeldPromptTerminal,
  type HeldPromptVerdict
} from './held-agent-prompt-resubmit'

const NOTICE =
  'You have 1 new orchestration message. Run: orca orchestration check --terminal term_worker'

const IDLE: AgentPromptActivity = {
  generation: 1,
  permissionSequence: 0,
  workingSequence: 0,
  explicitWorkingStartedAt: null,
  outputSequence: 0,
  status: 'idle'
}

/** An idle Codex composer: `draft` is what it shows; `enterStartsTurn` makes an Enter start a turn. */
function codexTerminal(options: { draft: string; enterStartsTurn: boolean }) {
  let activity = IDLE
  let draft: string | undefined = options.draft
  const pressEnter = vi.fn(() => {
    if (options.enterStartsTurn) {
      activity = { ...activity, workingSequence: activity.workingSequence + 1, status: 'working' }
      draft = undefined
    }
    return true
  })
  const terminal: HeldPromptTerminal = {
    agent: 'codex',
    readDraft: async () => draft,
    assertCurrent: () => {},
    pressEnter
  }
  return {
    terminal,
    pressEnter,
    startTurn: () => {
      activity = { ...activity, workingSequence: activity.workingSequence + 1, status: 'working' }
      draft = undefined
    },
    readActivity: () => activity
  }
}

async function confirm(fake: ReturnType<typeof codexTerminal>): Promise<HeldPromptVerdict> {
  const verdict = confirmHeldAgentPromptSubmit(fake.terminal, {
    baseline: IDLE,
    readActivity: fake.readActivity,
    prompt: NOTICE,
    // Codex's submitRetryDelayMs: one look at the composer after the first Enter.
    heldBudgetMs: 1200
  })
  await vi.advanceTimersByTimeAsync(10_000)
  return verdict
}

describe('confirming a typed mailbox notice was submitted', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('presses no second Enter once the first one started a turn', async () => {
    const fake = codexTerminal({ draft: NOTICE, enterStartsTurn: true })
    fake.startTurn()
    expect(await confirm(fake)).toBe('submitted')
    expect(fake.pressEnter).not.toHaveBeenCalled()
  })

  it('presses Enter again while the composer still holds exactly the notice', async () => {
    const fake = codexTerminal({ draft: NOTICE, enterStartsTurn: true })
    expect(await confirm(fake)).toBe('submitted')
    expect(fake.pressEnter).toHaveBeenCalledTimes(1)
  })

  it('reports the notice held when it is still in the composer after the retry', async () => {
    const fake = codexTerminal({ draft: NOTICE, enterStartsTurn: false })
    expect(await confirm(fake)).toBe('held')
    expect(fake.pressEnter).toHaveBeenCalledTimes(1)
  })

  it('never presses Enter over text that is not exactly the notice', async () => {
    const fake = codexTerminal({ draft: `${NOTICE} and also my own words`, enterStartsTurn: true })
    expect(await confirm(fake)).toBe('submitted')
    expect(fake.pressEnter).not.toHaveBeenCalled()
  })

  it('presses no Enter and cannot tell once the terminal is no longer the one typed into', async () => {
    const fake = codexTerminal({ draft: NOTICE, enterStartsTurn: true })
    fake.terminal.assertCurrent = () => {
      throw new Error('terminal_handle_stale')
    }
    expect(await confirm(fake)).toBe('unknown')
    expect(fake.pressEnter).not.toHaveBeenCalled()
  })

  it('cannot tell, and presses no Enter, while the screen cannot be read', async () => {
    const fake = codexTerminal({ draft: NOTICE, enterStartsTurn: false })
    fake.terminal.readDraft = async () => null
    expect(await confirm(fake)).toBe('unknown')
    expect(fake.pressEnter).not.toHaveBeenCalled()
  })
})
