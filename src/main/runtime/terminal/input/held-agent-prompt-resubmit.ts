import {
  isHeldAgentPromptDraft,
  openCodeCollapsesPaste
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import type { AgentPromptActivity } from './agent-prompt-submission-verification'
import {
  isAgentPromptStalledError,
  verifyAgentPromptSubmission
} from './agent-prompt-submission-verification'
import { TUI_AGENT_CONFIG } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'

/** How often a held prompt is re-read when the agent sets no blind-retry delay. */
export const HELD_PROMPT_RECHECK_MS = 1000

export type HeldAgentPrompt = {
  baseline: AgentPromptActivity
  readActivity: () => AgentPromptActivity
  prompt: string | undefined
  heldBudgetMs: number
}

/** The terminal a typed prompt went to, as the held-prompt retry reads and presses Enter in it. */
export type HeldPromptTerminal = {
  agent: TerminalAgent | null
  /** The composer's text; undefined when it is empty, null when the screen could not be read. */
  readDraft: () => Promise<string | null | undefined>
  /** Throws once the terminal no longer runs the process the prompt went to. */
  assertCurrent: () => void
  beforeWrite?: () => unknown
  /** Writes one Enter; false when the terminal refused it. */
  pressEnter: () => boolean
  signal?: AbortSignal
}

/** Whether a typed prompt was taken, still waits in the composer, or can no longer be told. */
export type HeldPromptVerdict = 'submitted' | 'held' | 'unknown'

function isOpenCode(agent: TerminalAgent | null): boolean {
  return agent === 'opencode' || agent === 'opencode2'
}

/** Whether an OpenCode send keeps retrying past its resolution: OpenCode inserts a paste it
 *  collapses into `[Pasted ~N lines]` asynchronously, so an Enter that beats it leaves the prompt
 *  unsent (#45760). */
export function armsOpenCodePasteRetry(held: HeldAgentPrompt): boolean {
  return (
    // Why: a busy OpenCode steers or queues the send with no new turn edge to end the wait on.
    held.baseline.status !== 'working' &&
    held.prompt !== undefined &&
    openCodeCollapsesPaste(held.prompt)
  )
}

/** Retry blind Enter and drafts held by Windows input-record pastes, unopened dsh launchpads or
 *  OpenCode's async paste; retries cannot fail a submitted prompt. */
export async function resubmitHeldAgentPrompt(
  terminal: HeldPromptTerminal,
  held: HeldAgentPrompt,
  composerReady: boolean
): Promise<number> {
  const { agent } = terminal
  const retryDelayMs = agent ? TUI_AGENT_CONFIG[agent]?.submitRetryDelayMs : undefined
  const prompt = held.prompt
  const openCode = isOpenCode(agent)
  const gated = held.heldBudgetMs > 0 && prompt !== undefined
  // Why: the draft reader knows dsh's launchpad, which its first-run guide covers once ready.
  const readsLaunchDraft = agent === 'dsh'
  let blind = composerReady && !readsLaunchDraft && retryDelayMs !== undefined
  if (!blind && !gated) {
    return 0
  }
  const recheckMs = retryDelayMs ?? HELD_PROMPT_RECHECK_MS
  // Why one recheck past the budget: the burst can end just before it, and a held prompt still needs Enter then.
  const deadline = Date.now() + held.heldBudgetMs + recheckMs
  let resubmits = 0
  let gatedResubmits = 0
  try {
    do {
      const waitMs = blind ? recheckMs : Math.min(recheckMs, deadline - Date.now())
      if (await agentPromptSettledWithin(held, Math.max(0, waitMs), terminal.signal)) {
        return resubmits
      }
      terminal.assertCurrent()
      // Retry only our prompt: Enter could submit user text or answer an overlay.
      const holdsPrompt = async (): Promise<boolean> =>
        prompt !== undefined &&
        isHeldAgentPromptDraft((await terminal.readDraft()) ?? undefined, prompt, 1 + resubmits)
      if (!blind && !(await holdsPrompt())) {
        // Gone after a gated retry means it was taken; before one, the burst may still be read.
        // dsh paints its draft at once and OpenCode once a file stat resolves, so gone means
        // it was taken (or dsh's guide covers it).
        if (gatedResubmits > 0 || readsLaunchDraft || openCode) {
          return resubmits
        }
        continue
      }
      await terminal.beforeWrite?.()
      // Recheck after yielding: read the screen before the synchronous deadline/turn checks to avoid stale writes.
      if (!blind && (!(await holdsPrompt()) || Date.now() >= deadline)) {
        return resubmits
      }
      if (await agentPromptSettledWithin(held, 0, terminal.signal)) {
        return resubmits
      }
      if (!terminal.pressEnter()) {
        return resubmits
      }
      resubmits += 1
      if (blind) {
        blind = false
      } else {
        gatedResubmits += 1
      }
    } while (gated && Date.now() < deadline)
  } catch {
    // Why: a refused retry leaves the first Enter's verdict to the verification that follows.
  }
  return resubmits
}

/** Presses Enter again while the composer holds exactly `held.prompt`, then says whether it still
 *  waits there: a typed prompt whose first Enter was swallowed is retried, never user text. */
export async function confirmHeldAgentPromptSubmit(
  terminal: HeldPromptTerminal,
  held: HeldAgentPrompt & { prompt: string }
): Promise<HeldPromptVerdict> {
  const resubmits = await resubmitHeldAgentPrompt(terminal, held, false)
  try {
    // Why first: a replaced process or stale flight can't say what became of the notice.
    terminal.assertCurrent()
    try {
      await verifyAgentPromptSubmission({
        baseline: held.baseline,
        readActivity: held.readActivity,
        allowOutputEvidence: false,
        timeoutMs: 0,
        signal: terminal.signal
      })
      return 'submitted'
    } catch (error) {
      // A permission prompt means the Enter started a turn; any other failure proves nothing.
      if (error instanceof Error && error.message === 'agent_prompt_blocked') {
        return 'submitted'
      }
      if (!isAgentPromptStalledError(error)) {
        return 'unknown'
      }
    }
    const draft = await terminal.readDraft()
    // Why: an unreadable screen or a replaced process proves neither a submit nor a held notice.
    terminal.assertCurrent()
    if (draft === null) {
      return 'unknown'
    }
    return isHeldAgentPromptDraft(draft, held.prompt, 1 + resubmits) ? 'held' : 'submitted'
  } catch {
    return 'unknown'
  }
}

/** True once a turn started, or a permission prompt or new process makes another Enter unsafe. */
async function agentPromptSettledWithin(
  held: HeldAgentPrompt,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<boolean> {
  try {
    await verifyAgentPromptSubmission({
      baseline: held.baseline,
      readActivity: held.readActivity,
      allowOutputEvidence: false,
      timeoutMs,
      signal
    })
    return true
  } catch (error) {
    return !isAgentPromptStalledError(error)
  }
}
