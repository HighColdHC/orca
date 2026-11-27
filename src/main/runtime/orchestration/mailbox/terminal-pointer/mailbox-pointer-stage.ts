import { formatMessagePointer, isMailboxPointerText } from '../formatting/message-formatting'
import type {
  OrchestrationMailboxPointerMessage,
  PointerDeliveryDependencies
} from './mailbox-pointer-delivery-contract'
import {
  shouldReleaseOrchestrationPointer,
  type OrchestrationMessageWaiter
} from './mailbox-pointer-eligibility'
import {
  isMailboxTerminalTakingInput,
  type OrchestrationMailboxTerminal
} from '../routing/mailbox-owner'
import type { OrchestrationDb } from '../../db/orchestration-db'
import type {
  OrchestrationMailboxDeliveryFlight,
  OrchestrationMailboxPointerState
} from './mailbox-pointer-state'
import {
  submitOrchestrationMailboxPointer,
  type OrchestrationMailboxPointerSubmitTarget
} from './mailbox-pointer-submit'

import {
  isSettledWrite,
  type WriteSettlement
} from '../../../../../shared/terminal/pty/lifecycle/pty-write-settlement'

type StagePointerArgs<TWaiter extends OrchestrationMessageWaiter> = {
  deps: PointerDeliveryDependencies<TWaiter>
  state: OrchestrationMailboxPointerState
  terminal: OrchestrationMailboxTerminal
  mailboxHandle: string
  messages: readonly OrchestrationMailboxPointerMessage[]
  heldDeliveryId?: string
  newestSequence: number
  enterDelayMs: (pointer: string) => number
  settle: (ptyId: string, flight: OrchestrationMailboxDeliveryFlight) => void
  redrive: (mailboxHandle: string, force?: boolean) => void
}

export function stageOrchestrationMailboxPointer<TWaiter extends OrchestrationMessageWaiter>(
  args: StagePointerArgs<TWaiter>
): void {
  const { ptyId } = args.terminal
  const expectedTarget = args.deps.resolveSubmitTarget(ptyId)
  if (!expectedTarget) {
    return
  }
  const db = args.deps.getDb()
  if (
    !db ||
    shouldReleaseOrchestrationPointer(
      db,
      args.mailboxHandle,
      args.messages,
      args.deps.getMessageWaiters(args.mailboxHandle)
    )
  ) {
    return
  }
  const flight = args.state.beginFlight(ptyId)
  // Why read first: a notice whose Enter was swallowed may still sit in the composer.
  void args.deps.readNoticeComposer(ptyId).then(
    (composer) => stageAfterComposerRead(args, flight, expectedTarget, composer),
    () => stageAfterComposerRead(args, flight, expectedTarget, null)
  )
}

function stageAfterComposerRead<TWaiter extends OrchestrationMessageWaiter>(
  args: StagePointerArgs<TWaiter>,
  flight: OrchestrationMailboxDeliveryFlight,
  expectedTarget: OrchestrationMailboxPointerSubmitTarget,
  composer: string | null | undefined
): void {
  const { ptyId } = args.terminal
  if (!args.state.isCurrentFlight(ptyId, flight)) {
    return
  }
  const db = args.deps.getDb()
  if (!db) {
    args.settle(ptyId, flight)
    return
  }
  // An unreadable screen can't rule out a notice there, and the read gave a person time to type or
  // a dialog time to open: type nothing unless delivery is still due, and read again shortly.
  if (composer === null || !isPointerStillDue(args, db, expectedTarget)) {
    args.settle(ptyId, flight)
    args.deps.retryDeliveryLater(ptyId)
    return
  }
  // An earlier notice still in the composer only needs its Enter: its check reads all unread mail.
  const heldNotice = composer !== undefined && isMailboxPointerText(composer) ? composer : null
  const reservationTarget = {
    ptyId,
    processIncarnation: expectedTarget.processIncarnation
  }
  flight.processIncarnation = expectedTarget.processIncarnation
  flight.stagedMessageIds = args.messages.map((message) => message.id)
  try {
    if (
      !db.stageMailboxPointerEnter(flight.stagedMessageIds, reservationTarget) ||
      !db.markMailboxPointerWriteAttempted(flight.stagedMessageIds, reservationTarget)
    ) {
      args.settle(ptyId, flight)
      // A reservation conflict must still drain parks left by earlier flights.
      args.redrive(args.mailboxHandle)
      return
    }
  } catch {
    // The reservation may already be durable; recovery decides whether redrive is safe.
    args.settle(ptyId, flight)
    return
  }
  // The watermark must not outlive its DB reservation or concurrent delivery stays parked.
  args.state.setWatermark(args.mailboxHandle, args.newestSequence, ptyId)
  const pointer = formatMessagePointer(
    args.messages.length,
    args.mailboxHandle,
    args.deps.getCliCommand(expectedTarget.terminal.handle),
    args.heldDeliveryId,
    expectedTarget.terminal.handle
  )
  // Only `refused` proves no bytes left, so only `refused` may release the reservation.
  const settlePointerWrite = (settlement: WriteSettlement): void => {
    if (settlement.outcome === 'unverifiable') {
      preserveAmbiguousWrite()
      return
    }
    finishPointerWriteAndStageEnter(
      args,
      ptyId,
      flight,
      expectedTarget,
      settlement,
      pointer,
      args.enterDelayMs(pointer)
    )
  }
  const preserveAmbiguousWrite = (): void => {
    if (!args.state.isCurrentFlight(ptyId, flight)) {
      return
    }
    args.state.deactivateWatermark(args.mailboxHandle, args.newestSequence, ptyId)
    args.settle(ptyId, flight)
  }
  if (heldNotice) {
    finishPointerWriteAndStageEnter(
      args,
      ptyId,
      flight,
      expectedTarget,
      { outcome: 'accepted' },
      heldNotice,
      0
    )
    return
  }
  try {
    const writeResult = args.deps.writePty(ptyId, pointer)
    if (isSettledWrite(writeResult)) {
      settlePointerWrite(writeResult)
      return
    }
    void writeResult.then(settlePointerWrite, preserveAmbiguousWrite).catch(() => undefined)
  } catch {
    preserveAmbiguousWrite()
  }
}

/** The gates delivery passed before the composer read, read again: the agent is at rest and taking
 *  input, the same process and mailbox, and the mail still wants a pointer. */
function isPointerStillDue<TWaiter extends OrchestrationMessageWaiter>(
  args: StagePointerArgs<TWaiter>,
  db: OrchestrationDb,
  expectedTarget: OrchestrationMailboxPointerSubmitTarget
): boolean {
  const { ptyId } = args.terminal
  const terminal = args.deps.getTerminal(ptyId)
  return (
    !!terminal &&
    isMailboxTerminalTakingInput(terminal) &&
    args.deps.isAgentSettledForDelivery(ptyId) &&
    args.deps.resolveSubmitTarget(ptyId)?.processIncarnation ===
      expectedTarget.processIncarnation &&
    args.deps.mailboxOwner.resolve(terminal, args.mailboxHandle, { routeDirectMail: false }) ===
      args.mailboxHandle &&
    !shouldReleaseOrchestrationPointer(
      db,
      args.mailboxHandle,
      args.messages,
      args.deps.getMessageWaiters(args.mailboxHandle)
    )
  )
}

function finishPointerWriteAndStageEnter<TWaiter extends OrchestrationMessageWaiter>(
  args: StagePointerArgs<TWaiter>,
  ptyId: string,
  flight: OrchestrationMailboxDeliveryFlight,
  expectedTarget: OrchestrationMailboxPointerSubmitTarget,
  settlement: Extract<WriteSettlement, { outcome: 'accepted' | 'refused' }>,
  pointer: string,
  enterDelayMs: number
): void {
  let delayedSettle = false
  try {
    if (!args.state.isCurrentFlight(ptyId, flight)) {
      return
    }
    const db = args.deps.getDb()
    if (settlement.outcome === 'refused') {
      db?.markAsUndelivered(flight.stagedMessageIds)
      if (args.state.clearWatermark(args.mailboxHandle, args.newestSequence, ptyId)) {
        // A delivery parked behind this watermark has to drain now that it is gone.
        args.redrive(args.mailboxHandle)
      }
      return
    }
    const submitEnter = (): void =>
      submitOrchestrationMailboxPointer(
        {
          mailboxOwner: args.deps.mailboxOwner,
          state: args.state,
          getDb: args.deps.getDb,
          resolveSubmitTarget: args.deps.resolveSubmitTarget,
          isLeafPtyProvenAbsent: args.deps.isLeafPtyProvenAbsent,
          isPtyAwaitingUserInput: args.deps.isPtyAwaitingUserInput,
          writePty: args.deps.writePty,
          armSubmitCheck: args.deps.armSubmitCheck,
          reportHeldNotice: args.deps.reportHeldNotice,
          settle: args.settle,
          redrive: args.redrive
        },
        {
          mailboxHandle: args.mailboxHandle,
          messages: args.messages,
          newestSequence: args.newestSequence,
          pointer,
          ptyId,
          flight,
          expectedTarget
        }
      )
    flight.submitEnter = submitEnter
    const deferredEnter = flight.idleObservedWhileDeferred
      ? args.state.takeDeferredEnter(ptyId)
      : null
    if (!deferredEnter && !flight.deferredUntilIdle) {
      flight.enterTimer = setTimeout(() => {
        flight.enterTimer = null
        flight.submitEnter = null
        submitEnter()
      }, enterDelayMs)
    }
    delayedSettle = true
    deferredEnter?.()
  } finally {
    if (!delayedSettle) {
      args.settle(ptyId, flight)
    }
  }
}
