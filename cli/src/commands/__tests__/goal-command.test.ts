import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

import { useChatStore } from '../../state/chat-store'
import { findCommand } from '../command-registry'
import {
  MAX_GOAL_OBJECTIVE_CHARS,
  MAX_GOAL_ROUNDS,
  MAX_GOAL_STALLS,
  buildGoalContinuationPrompt,
  buildGoalJudgePrompt,
  decideGoalAfterReview,
  formatGoalStatus,
  parseGoalCommand,
  stripOuterQuotes,
} from '../goal'

import type { ChatGoal } from '../../state/chat-store'
import type { RouterParams } from '../command-registry'
import type { TurnReview } from '@codebuff/common/constants/turn-review'

const activeGoal = (overrides: Partial<ChatGoal> = {}): ChatGoal => ({
  objective: 'add the thing and prove it with tests',
  status: 'active',
  roundsUsed: 0,
  stalls: 0,
  lastReason: null,
  lastNextStep: null,
  toolCallsAtLastCheck: 0,
  ...overrides,
})

const review = (partial: Partial<TurnReview>): TurnReview => ({
  verdict: null,
  reason: null,
  nextPrompt: null,
  actions: [],
  ...partial,
})

describe('parseGoalCommand', () => {
  test('bare invocation is status', () => {
    expect(parseGoalCommand('')).toEqual({ type: 'status' })
    expect(parseGoalCommand('   ')).toEqual({ type: 'status' })
  })

  test('controls are matched exactly, case-insensitively', () => {
    expect(parseGoalCommand('pause')).toEqual({ type: 'pause' })
    expect(parseGoalCommand('RESUME')).toEqual({ type: 'resume' })
    expect(parseGoalCommand('clear')).toEqual({ type: 'clear' })
    expect(parseGoalCommand('status')).toEqual({ type: 'status' })
  })

  test('text starting with a control word is still an objective', () => {
    expect(parseGoalCommand('pause the flaky test')).toEqual({
      type: 'set',
      objective: 'pause the flaky test',
    })
  })

  test('strips one pair of outer quotes', () => {
    expect(parseGoalCommand('"ship it"')).toEqual({
      type: 'set',
      objective: 'ship it',
    })
    expect(stripOuterQuotes('`x`')).toBe('x')
    expect(stripOuterQuotes('"unclosed')).toBe('"unclosed')
  })

  test('rejects objectives over the limit', () => {
    const action = parseGoalCommand('x'.repeat(MAX_GOAL_OBJECTIVE_CHARS + 1))
    expect(action.type).toBe('error')
  })
})

describe('decideGoalAfterReview', () => {
  test('no goal or a non-active goal is ignored', () => {
    expect(
      decideGoalAfterReview({ goal: null, review: null, toolUseSinceLastCheck: true })
        .outcome,
    ).toBe('ignore')
    expect(
      decideGoalAfterReview({
        goal: activeGoal({ status: 'paused' }),
        review: review({ verdict: 'needs_changes' }),
        toolUseSinceLastCheck: true,
      }).outcome,
    ).toBe('ignore')
  })

  test('ready completes the goal', () => {
    const decision = decideGoalAfterReview({
      goal: activeGoal(),
      review: review({ verdict: 'ready', reason: 'Tests pass.' }),
      toolUseSinceLastCheck: true,
    })
    expect(decision.outcome).toBe('done')
    if (decision.outcome === 'done') {
      expect(decision.goal.status).toBe('complete')
      expect(decision.systemMessage).toContain('Goal complete.')
    }
  })

  test('not_promising blocks instead of looping', () => {
    const decision = decideGoalAfterReview({
      goal: activeGoal(),
      review: review({
        verdict: 'not_promising',
        reason: 'Needs a credential only the user has.',
      }),
      toolUseSinceLastCheck: true,
    })
    expect(decision.outcome).toBe('blocked')
    if (decision.outcome === 'blocked') {
      expect(decision.goal.status).toBe('blocked')
      expect(decision.systemMessage).toContain('Goal blocked')
    }
  })

  test('needs_changes continues with the reason and next step', () => {
    const decision = decideGoalAfterReview({
      goal: activeGoal(),
      review: review({
        verdict: 'needs_changes',
        reason: 'No test output in the turn.',
        nextPrompt: 'Run bun test and show the result.',
      }),
      toolUseSinceLastCheck: true,
    })
    expect(decision.outcome).toBe('continue')
    if (decision.outcome === 'continue') {
      expect(decision.goal.roundsUsed).toBe(1)
      expect(decision.nextStep).toContain('bun test')
      const prompt = buildGoalContinuationPrompt({
        objective: decision.goal.objective,
        reason: decision.reason,
        nextStep: decision.nextStep,
        roundsUsed: decision.goal.roundsUsed,
      })
      expect(prompt).toContain('No test output in the turn.')
      expect(prompt).toContain('bun test')
    }
  })

  test('a missing verdict is still a rejection, not a pass', () => {
    const decision = decideGoalAfterReview({
      goal: activeGoal(),
      review: null,
      toolUseSinceLastCheck: true,
    })
    expect(decision.outcome).toBe('continue')
  })

  test('three stalls (no tool use) stop the loop', () => {
    let goal = activeGoal()
    let outcome: string = ''
    for (let i = 0; i < MAX_GOAL_STALLS; i++) {
      const decision = decideGoalAfterReview({
        goal,
        review: review({
          verdict: 'needs_changes',
          reason: `still missing thing ${i}`,
        }),
        toolUseSinceLastCheck: false,
      })
      outcome = decision.outcome
      if (decision.outcome !== 'ignore') goal = decision.goal
    }
    expect(outcome).toBe('stalled')
    expect(goal.status).toBe('stalled')
  })

  test('a repeated reason with tool use also stalls', () => {
    let goal = activeGoal()
    let outcome = ''
    for (let i = 0; i < MAX_GOAL_STALLS + 1; i++) {
      const decision = decideGoalAfterReview({
        goal,
        review: review({
          verdict: 'needs_changes',
          reason: 'Same. Thing-ish!',
        }),
        toolUseSinceLastCheck: true,
      })
      outcome = decision.outcome
      if (decision.outcome !== 'ignore') goal = decision.goal
    }
    expect(outcome).toBe('stalled')
  })

  test('the round budget pauses the goal', () => {
    const decision = decideGoalAfterReview({
      goal: activeGoal({ roundsUsed: MAX_GOAL_ROUNDS - 1 }),
      review: review({ verdict: 'needs_changes', reason: 'More to do.' }),
      toolUseSinceLastCheck: true,
    })
    expect(decision.outcome).toBe('paused')
    if (decision.outcome === 'paused') {
      expect(decision.goal.status).toBe('paused')
      expect(decision.goal.roundsUsed).toBe(MAX_GOAL_ROUNDS)
    }
  })
})

describe('goal prompts and status', () => {
  test('the judge prompt asks for the turn-review JSON shape', () => {
    const prompt = buildGoalJudgePrompt('do the thing')
    expect(prompt).toContain('do the thing')
    expect(prompt).toContain('"verdict"')
    expect(prompt).toContain('"actions": []')
    expect(prompt).toContain('needs_changes')
  })

  test('status formats the objective and counters', () => {
    expect(formatGoalStatus(null)).toContain('No goal is set')
    const text = formatGoalStatus(activeGoal({ roundsUsed: 2 }))
    expect(text).toContain('add the thing')
    expect(text).toContain(`2/${MAX_GOAL_ROUNDS}`)
  })
})

const createMockParams = (overrides: Partial<RouterParams> = {}): RouterParams =>
  ({
    agentMode: 'LITE',
    inputRef: { current: null },
    inputValue: '',
    isChainInProgressRef: { current: false },
    isStreaming: false,
    logoutMutation: {} as RouterParams['logoutMutation'],
    streamMessageIdRef: { current: null },
    addToQueue: mock(() => {}),
    clearMessages: mock(() => {}),
    saveToHistory: mock(() => {}),
    scrollToLatest: mock(() => {}),
    sendMessage: mock(async () => {}),
    setCanProcessQueue: mock(() => {}),
    setInputFocused: mock(() => {}),
    setInputValue: mock(() => {}),
    setIsAuthenticated: mock(() => {}),
    setMessages: mock(() => {}),
    setUser: mock(() => {}),
    ...overrides,
  }) as RouterParams

beforeEach(() => {
  useChatStore.getState().reset()
})

afterEach(() => {
  useChatStore.getState().reset()
})

describe('/goal command handler', () => {
  test('setting a goal stores it and sends the kickoff', async () => {
    const command = findCommand('goal')
    expect(command).toBeDefined()
    const params = createMockParams({ inputValue: '/goal fix the flaky test' })
    await command!.handler(params, 'fix the flaky test')

    const goal = useChatStore.getState().goal
    expect(goal?.objective).toBe('fix the flaky test')
    expect(goal?.status).toBe('active')
    expect(params.sendMessage).toHaveBeenCalled()
    const sent = (params.sendMessage as ReturnType<typeof mock>).mock
      .calls[0]?.[0]
    expect(sent.content).toContain('fix the flaky test')
    expect(sent.goalContinuation).toBeUndefined()
  })

  test('bare /goal prints status without sending', async () => {
    const command = findCommand('goal')!
    const params = createMockParams({ inputValue: '/goal' })
    await command.handler(params, '')
    expect(params.setMessages).toHaveBeenCalled()
    expect(params.sendMessage).not.toHaveBeenCalled()
  })

  test('pause, resume and clear mutate the stored goal', async () => {
    const command = findCommand('goal')!
    useChatStore.getState().setGoal(activeGoal({ objective: 'ship it' }))

    await command.handler(createMockParams(), 'pause')
    expect(useChatStore.getState().goal?.status).toBe('paused')

    const resumeParams = createMockParams()
    await command.handler(resumeParams, 'resume')
    expect(useChatStore.getState().goal?.status).toBe('active')
    expect(resumeParams.sendMessage).toHaveBeenCalled()

    await command.handler(createMockParams(), 'clear')
    expect(useChatStore.getState().goal).toBeNull()
  })

  test('resume with no goal explains instead of sending', async () => {
    const command = findCommand('goal')!
    const params = createMockParams()
    await command.handler(params, 'resume')
    expect(params.sendMessage).not.toHaveBeenCalled()
    expect(params.setMessages).toHaveBeenCalled()
  })

  test('an over-long objective is rejected without storing', async () => {
    const command = findCommand('goal')!
    const params = createMockParams()
    await command.handler(params, 'x'.repeat(MAX_GOAL_OBJECTIVE_CHARS + 1))
    expect(useChatStore.getState().goal).toBeNull()
    expect(params.sendMessage).not.toHaveBeenCalled()
  })

  test('/new clears the goal', () => {
    useChatStore.getState().setGoal(activeGoal())
    useChatStore.getState().reset()
    expect(useChatStore.getState().goal).toBeNull()
  })
})
