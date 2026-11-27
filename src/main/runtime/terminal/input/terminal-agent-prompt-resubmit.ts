import { OrcaRuntimeWithTitlelessPaneAgentIdentity } from '../wait/titleless-pane-agent-identity'
import type { RuntimeAgentPromptWriteOptions } from './agent-prompt-write-options'
import {
  AGENT_PROMPT_SUBMIT,
  getAgentPromptHeldSubmitBudgetMs,
  isHeldAgentPromptDraft
} from '../../../../shared/agent-launch/startup/agent-prompt-injection'
import {
  armsOpenCodePasteRetry,
  confirmHeldAgentPromptSubmit,
  HELD_PROMPT_RECHECK_MS,
  resubmitHeldAgentPrompt,
  type HeldAgentPrompt,
  type HeldPromptTerminal,
  type HeldPromptVerdict
} from './held-agent-prompt-resubmit'
import { TUI_AGENT_CONFIG } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import { readOpenCodeComposerDraft } from '../../../../shared/terminal/input/opencode-composer'
import type { TerminalAgent } from '../../../../shared/agent-status/identity/terminal-agent'

export abstract class OrcaRuntimeWithResubmitHeldAgentPrompt extends OrcaRuntimeWithTitlelessPaneAgentIdentity {
  /** The extra Enters a send waits for; OpenCode's paste retry runs on after the send instead. */
  protected resubmitHeldAgentPromptForSend(
    ptyId: string,
    generation: number,
    options: RuntimeAgentPromptWriteOptions,
    held: HeldAgentPrompt
  ): Promise<number> {
    const agent = this.getPtyAgent(ptyId)
    const terminal = this.heldPromptTerminal(ptyId, generation, agent, options)
    if (agent !== 'opencode' && agent !== 'opencode2') {
      return resubmitHeldAgentPrompt(terminal, held, options.composerReady === true)
    }
    if (armsOpenCodePasteRetry(held)) {
      // Why: its first recheck is a second away, so it must not delay the send's acceptance.
      const retry = resubmitHeldAgentPrompt(terminal, held, options.composerReady === true).then(
        () => undefined,
        () => undefined
      )
      options.onHeldPromptRetry?.(retry)
    }
    return Promise.resolve(0)
  }

  /** Arms, before its Enter, the check that a typed mailbox notice was submitted: the send's
   *  held-prompt retry, then whether it still waits. Null when an idle-to-working edge can't tell. */
  protected armMailNoticeSubmitCheck(
    handle: string,
    ptyId: string,
    notice: string,
    isCurrent: () => boolean
  ): (() => Promise<HeldPromptVerdict>) | null {
    let baseline: HeldAgentPrompt['baseline']
    try {
      baseline = this.getAgentPromptActivity(handle, ptyId)
    } catch {
      return null
    }
    // Why: a working agent queues the notice with no new turn edge to confirm it by.
    if (baseline.status === 'working' || baseline.status === 'permission') {
      return null
    }
    const agent = this.getPtyAgent(ptyId)
    const terminal = this.heldPromptTerminal(
      ptyId,
      baseline.generation,
      agent,
      { inputKind: 'orchestration', signal: this.getPtyLifecycleSignal(ptyId) },
      isCurrent
    )
    const retryDelayMs = agent ? TUI_AGENT_CONFIG[agent]?.submitRetryDelayMs : undefined
    const held = {
      baseline,
      readActivity: () => this.getAgentPromptActivity(handle, ptyId),
      prompt: notice,
      // Why the floor: every agent gets one look at its composer after the notice's Enter.
      heldBudgetMs: Math.max(
        getAgentPromptHeldSubmitBudgetMs(this.getPtyWriteHostPlatform(ptyId), agent, notice),
        retryDelayMs ?? HELD_PROMPT_RECHECK_MS
      )
    }
    return () => confirmHeldAgentPromptSubmit(terminal, held)
  }

  /** Whether the composer still shows exactly `notice`, after its Enter and one retry. */
  protected async isMailNoticeHeld(ptyId: string, notice: string): Promise<boolean> {
    const agent = this.getPtyAgent(ptyId)
    const draft = await this.readHeldPromptDraft(
      ptyId,
      agent === 'opencode' || agent === 'opencode2'
    )
    return isHeldAgentPromptDraft(draft, notice, 2)
  }

  private heldPromptTerminal(
    ptyId: string,
    generation: number,
    agent: TerminalAgent | null,
    options: Pick<RuntimeAgentPromptWriteOptions, 'inputKind' | 'signal' | 'beforeWrite'>,
    isCurrent: () => boolean = () => true
  ): HeldPromptTerminal {
    const openCode = agent === 'opencode' || agent === 'opencode2'
    return {
      agent,
      readDraft: () => this.readHeldPromptDraft(ptyId, openCode),
      assertCurrent: () => {
        this.assertAgentPromptGeneration(ptyId, generation)
        if (!isCurrent()) {
          throw new Error('terminal_handle_stale')
        }
      },
      beforeWrite: () => options.beforeWrite?.(ptyId),
      pressEnter: () =>
        this.ptyController?.write(ptyId, AGENT_PROMPT_SUBMIT, options.inputKind) === true,
      signal: options.signal
    }
  }

  private async readHeldPromptDraft(ptyId: string, openCode: boolean): Promise<string | undefined> {
    // Why: this read also catches the emulator up to the latest output.
    const screen = await this.readCurrentTerminalWaitScreen(ptyId)
    if (!openCode || !screen) {
      return screen?.draft
    }
    // Why: OpenCode's composer has no prompt glyph, so read its box from the caught-up grid.
    const context = this.readWholeScreenModel(ptyId)?.emulator.getCursorLineContext()
    return (context && readOpenCodeComposerDraft(context)) ?? undefined
  }
}
