import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

type Engine = Parameters<TestBody>[0]
type On = Parameters<TestBody>[1]

const BAND = {
  plugin: 'cc-capsule',
  component: 'BesidePrompt',
  props: { maxColumns: 40, floatRows: 20, floatColumns: 120, isWorking: false, view: {} },
} as const

const MODES = {
  plugin: 'cc-capsule',
  component: 'SessionMode',
  props: { modes: [] as string[] },
} as const

const NOW = Date.parse('2026-12-04T12:00:00Z')

// What the desktop capsule shows, then its card, opened by a click and closed again.
async function shown($: Engine) {
  const foot = await $.ui.mount({ ...MODES, surface: 'desktop' })
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const chip = (await foot.find({ key: 'ul-chip' }))?.text ?? ''
  if (await band.find({ key: 'ul-card' })) throw new Error('the card shows before a click')
  await foot.press({ key: 'ul-toggle' })
  const card = (await band.find({ key: 'ul-card' }))?.text ?? ''
  await foot.press({ key: 'ul-toggle' })
  if (await band.find({ key: 'ul-card' })) throw new Error('the card stays after a second click')
  await band.unmount()
  await foot.unmount()
  return `${chip} | ${card}`
}

test('desktop hint line and terminal mode slot show the figures', async ($, on) => {
  let t = NOW
  on('clock.now', () => ({ value: t }))
  on('clock.every', () => ({ value: { cancel() {} } }))
  on('store.set', () => ({ value: undefined }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  // A response whose first token lands 1.2 s in, then 136 tokens in 2 s.
  on('turn.step', async function* (_, e) {
    t = NOW + 1200
    yield { kind: 'text' as const, index: 0, text: 'hi' }
    t = NOW + 3200
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'hi',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: {
        model: 'm',
        input_tokens: 10,
        output_tokens: 136,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 10,
      },
    }
  })

  await $.session.measure({
    context: { window: 200000, tokens: 76000, percent: 38 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 23.5, resetsAt: '2026-12-04T14:16:00Z' },
      { kind: 'seven_day', percentUsed: 96, resetsAt: '2026-12-10T05:00:00Z' },
    ],
    promptCache: { isWarm: true, ttl: '5m', expiresAt: NOW + 3200 + 222_000 },
    changed: ['context', 'rateLimits', 'promptCache'],
  })
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1 })) {
    // drain
  }

  const desk = await shown($)
  // The capsules, then their cards.
  expect(desk).toStartWith('⛁ 38% · 5h 23% · 7d 96% |')
  expect(desk).toContain('76k / 200k')
  expect(desk).toContain('首字 1.2s')
  expect(desk).toContain('本轮')
  expect(desk).toContain('缓存 80% !即将过期')
  expect(desk).toContain('38% 已用76k / 200k')
  expect(desk).toContain('68.0 tok/s本轮3s输出136')
  expect(desk).toContain('5h重置2h16m')
  expect(desk).toContain('7d重置5d17h')
  expect(desk).not.toContain('◷')

  const term = await $.ui.mount({ ...MODES, surface: 'terminal' })
  expect((await term.find({ type: 'Text', text: /^5h / }))?.text).toBe('5h 23% · 7d 96% · ctx 38% · cache 80% · 1.2s · 68 tok/s')
  await term.unmount()

  // The terminal's text line stays off the desktop footer, which has the capsule.
  const deskModes = await $.ui.mount({ ...MODES, surface: 'desktop' })
  expect(await deskModes.find({ type: 'Text', text: /· ctx / })).toBeUndefined()
  expect(await deskModes.find({ key: 'ul-chip' })).toBeDefined()
  await deskModes.unmount()
})

test('before any reading every figure is a dash', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  const desk = await shown($)
  expect(desk).toStartWith('⛁ – · 5h – · 7d – |')
  // A new session has no cache yet: not the same as an expired one.
  expect(desk).toContain('暂无缓存')
  expect(desk).not.toContain('已过期')
})

// Timers held by the test: each `clock.after` waits until the test fires it.
function heldTimers(on: On) {
  const waits: { ms: number; fire: () => void }[] = []
  on('clock.after', (_, e) => new Promise(resolve => waits.push({ ms: e.ms, fire: () => resolve({ value: undefined }) })))
  return waits
}

// Lets a fired timer's work run to its end: the runner's macrotask queue.
const later = (globalThis as unknown as { setTimeout: (fn: () => void, ms: number) => void }).setTimeout
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise<void>(r => later(r, 0))
}

function autoCompactSetup($: Engine, on: On, opts: { now?: () => number; compact?: () => { skip: string } } = {}) {
  on('clock.now', () => ({ value: opts.now ? opts.now() : NOW }))
  on('clock.every', () => ({ value: { cancel() {} } }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } }))
  const compacts: unknown[] = []
  on('session.compact', (_, e) => {
    compacts.push(e)
    if (opts.compact) return opts.compact()
    return { messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }], tokensBefore: 312_000, tokensAfter: 41_000 }
  })
  const toasts: string[] = []
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  const waits = heldTimers(on)
  // Keep awake: each spawned caffeinate prints a pid and runs until /bin/kill names it.
  const spawns: { argv: readonly string[]; pid: string }[] = []
  const kills: string[] = []
  const alive = new Map<string, () => void>()
  on('session.machine', () => ({ value: { sysname: 'Darwin', release: '27.2.0', machine: 'arm64', packageManagers: [], runtimes: [] } }))
  on('process.spawn', async function* (_, e) {
    const pid = String(4000 + spawns.length)
    spawns.push({ argv: e.argv, pid })
    const exited = new Promise<void>(resolve => alive.set(pid, resolve))
    yield { stream: 'stdout' as const, text: `${pid}\n` }
    await exited
    return { value: { code: null, signal: 'SIGTERM' } }
  })
  on('process.run', (_, e) => {
    const pid = e.argv[1] ?? ''
    if (e.argv[0] === '/bin/kill') kills.push(pid)
    alive.get(pid)?.()
    alive.delete(pid)
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  const running = () => [...alive.keys()]
  const measure = (tokens: number, cacheLeftMs: number) =>
    $.session.measure({
      context: { window: 1_000_000, tokens, percent: tokens / 10_000 },
      rateLimits: [],
      promptCache: { isWarm: true, ttl: '1h', expiresAt: NOW + cacheLeftMs },
      changed: ['context', 'promptCache'],
    })
  const line = async () => {
    return shown($)
  }
  return { compacts, toasts, waits, measure, line, spawns, kills, running }
}

test('an armed auto compact keeps the Mac awake until it has run, then lets it sleep', async ($, on) => {
  const { compacts, waits, measure, spawns, kills, running } = autoCompactSetup($, on)

  await measure(312_000, 60 * 60_000)
  await $.session.state({ status: 'idle' })
  await settle()
  // One caffeinate, idle sleep only, until 5 minutes past the 50m mark.
  expect(spawns.length).toBe(1)
  expect(spawns[0]?.argv).toEqual(['/bin/sh', '-c', 'echo $$; exec /usr/bin/caffeinate -i -t "$0"', String(55 * 60)])
  expect(running()).toEqual(['4000'])

  // Re-arming for the same time keeps the same child.
  await $.session.state({ status: 'idle' })
  await settle()
  expect(spawns.length).toBe(1)

  waits.at(-1)?.fire()
  await settle()
  expect(compacts.length).toBe(1)
  expect(kills).toEqual(['4000'])
  expect(running()).toEqual([])
})

test('a turn, /idlecompact off or a new expiry ends or moves the keep-awake', async ($, on) => {
  const { spawns, kills, running, measure } = autoCompactSetup($, on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  await $.session.state({ status: 'idle' })
  await measure(312_000, 60 * 60_000)
  await settle()
  expect(running()).toEqual(['4000'])

  // A turn starts: nothing armed, so the Mac may sleep.
  await $.session.state({ status: 'busy' })
  await settle()
  expect(kills).toEqual(['4000'])
  expect(running()).toEqual([])

  // Idle again with a new expiry: a new child for the new time.
  await measure(312_000, 30 * 60_000)
  await $.session.state({ status: 'idle' })
  await settle()
  expect(spawns.length).toBe(2)
  expect(spawns[1]?.argv.at(-1)).toBe(String(25 * 60))
  expect(running()).toEqual(['4001'])

  await $.command.run({ command: 'idlecompact', args: 'off' })
  await settle()
  expect(running()).toEqual([])
})

test('idle at 200k arms an auto compact 10 minutes before the cache expires, as the countdown reaches zero', async ($, on) => {
  const { compacts, toasts, waits, measure, line } = autoCompactSetup($, on)

  await measure(312_000, 60 * 60_000)
  await $.session.state({ status: 'idle' })
  expect(waits.at(-1)?.ms).toBe(50 * 60_000)
  expect(await line()).toContain('31% · 5h – · 7d – | 缓存 – ✓50m 后压缩')
  const term = await $.ui.mount({ ...MODES, surface: 'terminal' })
  expect((await term.find({ type: 'Text', text: /^5h / }))?.text).toContain('ctx 31% ⏳ 50:00 后自动 compact · cache')
  await term.unmount()
  // The old hint is gone.
  expect(await line()).not.toContain('/compact')

  waits.at(-1)?.fire()
  await settle()
  expect(compacts.length).toBe(1)
  expect(toasts).toEqual(['已自动 compact：312k → 41k'])
  // Compacted below 200k: no new countdown.
  expect(await line()).not.toContain('后压缩')
})

test('no auto compact below 200k, while busy or waiting, or with 10 minutes of cache or less', async ($, on) => {
  const { compacts, waits, measure, line } = autoCompactSetup($, on)

  await $.session.state({ status: 'idle' })
  await measure(199_000, 60 * 60_000)
  expect(await line()).not.toContain('后压缩')

  await measure(312_000, 10 * 60_000)
  expect(await line()).not.toContain('后压缩')

  await $.session.state({ status: 'waiting', waitingFor: 'input needed' })
  await measure(312_000, 60 * 60_000)
  expect(await line()).not.toContain('后压缩')

  // Armed while idle, then a turn starts: the countdown goes, and the old timer does nothing.
  await $.session.state({ status: 'idle' })
  expect(await line()).toContain('50m 后压缩')
  await $.session.state({ status: 'busy' })
  expect(await line()).not.toContain('后压缩')
  for (const w of waits) w.fire()
  await settle()
  expect(compacts.length).toBe(0)
})

test('context is blue, then yellow from 250k or 70% of the window, red from 500k or 90%', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  const color = async (tokens: number, window: number) => {
    await $.session.measure({ context: { window, tokens }, rateLimits: [], changed: ['context'] })
    const ui = await $.ui.mount({ ...MODES, surface: 'desktop' })
    const c = (await ui.findAll({ type: 'Text' })).find(t => t.text.startsWith('⛁'))?.props.color
    await ui.unmount()
    return c
  }
  expect(await color(100_000, 1_000_000)).toBe('#388BFD')
  expect(await color(300_000, 1_000_000)).toBe('warning')
  expect(await color(600_000, 1_000_000)).toBe('error')
  expect(await color(100_000, 200_000)).toBe('#388BFD')
  expect(await color(150_000, 200_000)).toBe('warning')
  expect(await color(185_000, 200_000)).toBe('error')
})

test('5h turns yellow from 60%, 7d from 80%, both red from 90%', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('store.set', () => ({ value: undefined }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  // The color of each figure in the quota capsule, 5h then 7d.
  const colors = async (five: number, week: number) => {
    await $.session.measure({
      context: { window: 1_000_000 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: five, resetsAt: '2026-12-04T14:00:00Z' },
        { kind: 'seven_day', percentUsed: week, resetsAt: '2026-12-10T05:00:00Z' },
      ],
      changed: ['rateLimits'],
    })
    const ui = await $.ui.mount({ ...MODES, surface: 'desktop' })
    const of = async (p: number) => (await ui.findAll({ type: 'Text', text: `${p}%` })).find(t => t.text === `${p}%`)?.props.color
    const out = [await of(five), await of(week)]
    await ui.unmount()
    return out
  }
  expect(await colors(59, 79)).toEqual(['#00B386', '#A371F7'])
  expect(await colors(60, 80)).toEqual(['warning', 'warning'])
  expect(await colors(89, 90)).toEqual(['warning', 'error'])
})

test('a reload picks up the warm cache at once', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: { cancel() {} } }))
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 1_000_000, tokens: 250_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '1h', expiresAt: NOW + 59 * 60_000 } },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.unmount()
  expect(await shown($)).toContain('✓49m 后过期')
})

test('the cache countdown aims 10 minutes short, shows seconds in its last minute, then 即将过期 until it expires', async ($, on) => {
  let now = NOW
  on('clock.now', () => ({ value: now }))
  on('clock.every', () => ({ value: { cancel() {} } }))
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 1_000_000, tokens: 250_000 }, rateLimits: [], promptCache: { isWarm: true, ttl: '1h', expiresAt: NOW + 661_000 } },
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const line = async () => {
    return shown($)
  }

  expect(await line()).toContain('2m 后过期')
  now = NOW + 19_000
  expect(await line()).toContain('42s 后过期')
  now = NOW + 120_000
  expect(await line()).toContain('!即将过期')
  now = NOW + 661_000
  expect(await line()).not.toContain('后过期')
  expect(await line()).toContain('已过期')
})

test('after a compaction ctx shows the local estimate until the next response', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: { cancel() {} } }))
  heldTimers(on)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: {
        window: 1_000_000,
        tokens: 393_000,
        breakdown: {
          categories: [
            { id: 'system_prompt', name: 'System prompt', tokens: 12_000, color: 'x', isDeferred: false, kind: 'used' },
            { id: 'system_tools', name: 'System tools', tokens: 40_000, color: 'x', isDeferred: false, kind: 'used' },
            { id: 'messages', name: 'Messages', tokens: 38_000, color: 'x', isDeferred: false, kind: 'used' },
            { id: 'mcp_tools_deferred', name: 'MCP tools', tokens: 9_000, color: 'x', isDeferred: true, kind: 'deferred' },
            { id: 'autocompact_buffer', name: 'Autocompact buffer', tokens: 33_000, color: 'x', isDeferred: false, kind: 'buffer' },
            { id: 'free_space', name: 'Free space', tokens: 868_000, color: 'x', isDeferred: false, kind: 'free' },
          ],
        },
      },
      rateLimits: [],
    },
  }))
  const line = async () => {
    return shown($)
  }

  await $.session.measure({
    context: { window: 1_000_000, tokens: 393_000, percent: 39.3 },
    rateLimits: [],
    promptCache: { isWarm: true, ttl: '1h', expiresAt: NOW + 30 * 60_000, recacheTokens: 393_000 },
    changed: ['context', 'promptCache'],
  })
  expect(await line()).toContain('393k / 1M')
  expect(await line()).toContain('20m 后压缩')

  // The compaction request moves the cache and drops its recache figure.
  await $.session.measure({
    rateLimits: [],
    promptCache: { isWarm: true, ttl: '1h', expiresAt: NOW + 60 * 60_000 },
    changed: ['promptCache'],
  })
  expect(await line()).toContain('≈9% · ')
  expect(await line()).toContain('≈90k / 1M')

  // The next response reports the real fill.
  await $.session.measure({
    context: { window: 1_000_000, tokens: 93_000, percent: 9.3 },
    rateLimits: [],
    changed: ['context'],
  })
  expect(await line()).toContain('93k / 1M')
})

test('a compaction that went past this mod hooks is caught by the cache dropping its recache figure', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ value: { cancel() {} } }))
  heldTimers(on)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: {
        window: 1_000_000,
        tokens: 255_000,
        breakdown: {
          categories: [
            { id: 'system_tools', name: 'System tools', tokens: 40_000, color: 'x', isDeferred: false, kind: 'used' },
            { id: 'messages', name: 'Messages', tokens: 12_000, color: 'x', isDeferred: false, kind: 'used' },
            { id: 'free_space', name: 'Free space', tokens: 948_000, color: 'x', isDeferred: false, kind: 'free' },
          ],
        },
      },
      rateLimits: [],
    },
  }))
  const line = async () => {
    return shown($)
  }
  const cacheAt = (left: number, recacheTokens?: number) => ({
    isWarm: true,
    ttl: '1h' as const,
    expiresAt: NOW + left,
    ...(recacheTokens === undefined ? {} : { recacheTokens }),
  })

  await $.session.measure({
    context: { window: 1_000_000, tokens: 255_000, percent: 25.5 },
    rateLimits: [],
    promptCache: cacheAt(30 * 60_000, 255_000),
    changed: ['context', 'promptCache'],
  })
  await $.session.state({ status: 'idle' })
  expect(await line()).toContain('255k / 1M')
  expect(await line()).toContain('20m 后压缩')

  // Neither session.compact nor session.append reaches the mod: only the cache moves,
  // its expiry pushed out by the summary request and its recache figure gone.
  await $.session.measure({
    context: { window: 1_000_000, tokens: 255_000, percent: 25.5 },
    rateLimits: [],
    promptCache: cacheAt(60 * 60_000),
    changed: ['promptCache'],
  })
  const text = await line()
  expect(text).toContain('≈52k / 1M')
  expect(text).not.toContain('后压缩')
  // Under 200k the cache countdown is not shown.
  expect(text).not.toContain('◷')

  // A late reading of the old context does not undo the estimate.
  await $.session.measure({ context: { window: 1_000_000, tokens: 255_000, percent: 25.5 }, rateLimits: [], changed: ['context'] })
  expect(await line()).toContain('≈52k / 1M')
  // The next real response does.
  await $.session.measure({
    context: { window: 1_000_000, tokens: 58_000, percent: 5.8 },
    rateLimits: [],
    promptCache: cacheAt(60 * 60_000, 58_000),
    changed: ['context', 'promptCache'],
  })
  expect(await line()).toContain('58k / 1M')
})

test('/idlecompact off keeps this session from compacting; on arms it again', async ($, on) => {
  const { compacts, waits, measure, line } = autoCompactSetup($, on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.state({ status: 'idle' })
  await measure(312_000, 60 * 60_000)
  expect(await line()).toContain('50m 后压缩')

  expect((await $.command.run({ command: 'idlecompact', args: 'off' })).text).toContain('已关闭')
  expect(await line()).not.toContain('后压缩')
  expect(await line()).toContain('50m 后过期')
  for (const w of waits) w.fire()
  await settle()
  expect(compacts.length).toBe(0)
  expect((await $.command.run({ command: 'idlecompact', args: '' })).text).toContain('已关闭')

  expect((await $.command.run({ command: 'idlecompact', args: 'on' })).text).toContain('空闲 50 分钟后压缩')
  expect(await line()).toContain('50m 后压缩')
})

// Diagnostics: a vetoed or failed compaction says why, in the toast, the transcript and
// /idlecompact log, where it once vanished without a trace.
function withMemoryStore(on: On) {
  const kept = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => (kept.set(e.key, e.value), { value: undefined }))
  const logs: string[] = []
  on('ui.log', (_, e) => (logs.push(e.text), { value: undefined }))
  return logs
}

test('a vetoed auto compact logs the veto instead of vanishing', async ($, on) => {
  const logs = withMemoryStore(on)
  const { toasts, waits, measure } = autoCompactSetup($, on, { compact: () => ({ skip: 'sec-default: plugin compaction refused' }) })

  await measure(312_000, 60 * 60_000)
  await $.session.state({ status: 'idle' })
  waits.at(-1)?.fire()
  await settle()
  expect(toasts).toEqual(['自动 compact 被否决：sec-default: plugin compaction refused'])
  expect(logs.some(l => l.includes('到点，开始压缩'))).toBe(true)
  const log = (await $.command.run({ command: 'idlecompact', args: 'log' })).text ?? ''
  expect(log).toContain('已设定')
  expect(log).toContain('压缩被否决：sec-default: plugin compaction refused')
})

test('a compaction that throws logs the error; /idlecompact test runs the same call', async ($, on) => {
  withMemoryStore(on)
  const { toasts, waits, measure } = autoCompactSetup($, on, {
    compact: () => {
      throw new Error('a turn is running')
    },
  })

  await measure(50_000, 60 * 60_000)
  await $.session.state({ status: 'idle' })
  expect((await $.command.run({ command: 'idlecompact', args: 'test' })).text).toContain('5 秒后')
  waits.at(-1)?.fire()
  await settle()
  expect(toasts[0]).toContain('自动 compact 失败')
  // The engine skips a hook that throws and goes on; whatever it then rejects with
  // is what the log must carry.
  const log = (await $.command.run({ command: 'idlecompact', args: 'log' })).text ?? ''
  expect(log).toContain('测试：开始压缩（上下文 50k）')
  expect(log).toContain('压缩出错')
})

test('an armed compaction that finds the cache gone logs why it skipped', async ($, on) => {
  withMemoryStore(on)
  let t = NOW
  const { compacts, waits, measure } = autoCompactSetup($, on, { now: () => t })

  await measure(312_000, 60 * 60_000)
  await $.session.state({ status: 'idle' })
  t = NOW + 2 * 60 * 60_000 // the Mac slept past the expiry
  waits.at(-1)?.fire()
  await settle()
  expect(compacts.length).toBe(0)
  const log = (await $.command.run({ command: 'idlecompact', args: 'log' })).text ?? ''
  expect(log).toContain('到点未压缩：缓存已过期')
})
