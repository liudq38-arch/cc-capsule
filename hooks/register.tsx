import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren, RenderInput } from 'claude-code'

import type { Breakdown, CacheTotals, ContextFill, Limit, Speed, TurnStats } from '../types'

const limits = atom({ plugin: 'cc-capsule', key: 'limits' } as const, [] as Limit[])
const context = atom({ plugin: 'cc-capsule', key: 'context' } as const, null as ContextFill | null)
const cache = atom({ plugin: 'cc-capsule', key: 'cache' } as const, { read: 0, total: 0 } as CacheTotals)

const speed = atom({ plugin: 'cc-capsule', key: 'speed' } as const, null as Speed | null)
const cacheExpiresAt = atom({ plugin: 'cc-capsule', key: 'cacheExpiresAt' } as const, null as number | null)
// When the armed auto compact runs, in `$.clock.now()`'s ms; null while none is armed.
const autoCompactAt = atom({ plugin: 'cc-capsule', key: 'autoCompactAt' } as const, null as number | null)
const breakdown = atom({ plugin: 'cc-capsule', key: 'breakdown' } as const, null as Breakdown | null)
const turn = atom({ plugin: 'cc-capsule', key: 'turn' } as const, null as TurnStats | null)
const expanded = atom({ plugin: 'cc-capsule', key: 'expanded' } as const, false)
// Whether /idlecompact off turned auto compact off for this session.
const autoOff = atom({ plugin: 'cc-capsule', key: 'autoOff' } as const, false)

const STORE_KEY = 'limits'

// Quota is account-wide: keep the last reading so a new session shows it
// before its first response, as long as that window has not reset yet.
function stillOpen(list: readonly Limit[], now: number) {
  return list.filter(l => l.resetsAt === undefined || Date.parse(l.resetsAt) > now)
}

// Quota levels: 0 fine, 1 from the warn mark (yellow / warning), 2 from ALERT_AT (red / error).
// The 5-hour window warns from WARN_AT; the weekly one, slower to refill, from WEEK_WARN_AT.
const WARN_AT = 60
const WEEK_WARN_AT = 80
const ALERT_AT = 90
const level = (p: number | undefined, warnAt = WARN_AT) => (p === undefined || p < warnAt ? 0 : p >= ALERT_AT ? 2 : 1)

// Terminal: plain until a figure nears its limit, then warning, then error.
function tone(p: number | undefined, warnAt = WARN_AT) {
  return [undefined, 'warning', 'error'][level(p, warnAt)]
}

const pct = (p: number | undefined) => (p === undefined ? '–' : `${Math.floor(p)}%`)

// Time the prompt cache has left, m:ss; empty once it has expired.
function cacheLeft(expiresAt: number | null, now: number) {
  if (expiresAt === null || expiresAt <= now) return ''
  const sec = Math.ceil((expiresAt - now) / 1000)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

// The same, for the ◷ segment: whole minutes rounded up (60m … 1m), then seconds
// in the last minute (59s … 1s); empty once it has expired.
function cacheMinutes(expiresAt: number | null, now: number) {
  if (expiresAt === null || expiresAt <= now) return ''
  const sec = Math.ceil((expiresAt - now) / 1000)
  return sec < 60 ? `${sec}s` : `${Math.ceil(sec / 60)}m`
}

// The ◷ countdown shows only from this much context, where auto compact also arms:
// below it an expired cache costs little to write again (at 2× the input price a
// 100k rewrite costs about what compacting does), so neither is worth it.
const CACHE_SHOW_AT = 200_000

// The countdown aims this far short of the real expiry (a 1h cache reads 50m), so
// a prompt sent as it nears zero still lands on a warm cache; an armed auto compact
// fires as it reaches zero. Inside the margin the pill says 即将过期 until the cache
// is gone. Yellow for its last CACHE_WARN, red inside the margin.
const CACHE_MARGIN = 10 * 60_000
const CACHE_WARN = 5 * 60_000

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

// Auto compact: while the session sits idle with at least AUTO_COMPACT_AT of context,
// compact AUTO_COMPACT_LEAD before the prompt cache expires, when the countdown reaches
// zero (the user's pick: 50m into a 1h cache). Coming
// back after the expiry would rewrite the whole context at full price; compacting while
// the cache is still warm reads it cheaply and leaves a much smaller one. Never once the
// cache has expired: the compaction would then rewrite the whole context itself.
const AUTO_COMPACT_AT = CACHE_SHOW_AT
const AUTO_COMPACT_LEAD = CACHE_MARGIN
const autoHint = (left: string) => `⏳ ${left} 后自动 compact`
// Context meter: yellow from CTX_WARN_AT tokens, red from CTX_ALERT_AT.
const CTX_WARN_AT = 250_000
const CTX_ALERT_AT = 500_000
// Or by how full the window is, for a model whose window ends before those marks.
const CTX_WARN_PCT = 70
const CTX_ALERT_PCT = 90
const ctxLevel = (cx: ContextFill | null) => (cx === null ? 0 : Math.max(
  cx.tokens >= CTX_ALERT_AT ? 2 : cx.tokens >= CTX_WARN_AT ? 1 : 0,
  cx.percent >= CTX_ALERT_PCT ? 2 : cx.percent >= CTX_WARN_PCT ? 1 : 0))

// Token counts, short: 393k, 1M, 1.2M.
function tokens(n: number) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${n >= 1e4 ? Math.round(n / 1e3) : +(n / 1e3).toFixed(1)}k`
  return String(n)
}

function contextFill(u: { tokens?: number; window: number; percent?: number }): ContextFill | null {
  if (u.tokens === undefined || !u.window) return null
  return { tokens: u.tokens, window: u.window, percent: u.percent ?? (u.tokens * 100) / u.window }
}

// ── Desktop: one capsule above the prompt; a click opens its card ─────────────
//
//   ⛁ 45% · 5h 1% · 7d 38%
//
// After agy-capsule: borderless figures, each in its own accent with a muted
// label, the theme's warning or error color when one needs attention. Session
// first (context, cache), then the account's quota, speed last. The whole row
// is one button: a click opens the card above it (the band clips anything
// placed outside it, so the card sits in the flow), a second click closes it.

// agy-capsule's four context colors and its meter gray; status colors follow
// the person's theme.
const C = {
  muted: '#8E8E93',
  ink: 'text',
  amber: '#D4940A',
  blue: '#388BFD',
  green: '#00B386',
  orange: '#E86A24',
  purple: '#A371F7',
  track: '#8E8E933D',
  border: '#80808040',
  card: '#80808012',
  fill: '#8080801F',
  bar: '#8E8E9399',
  ok: 'success',
  warn: 'warning',
  bad: 'error',
} as const
const GROUPS = [
  { key: 'system', label: '系统', color: C.amber },
  { key: 'tools', label: '工具', color: C.blue },
  { key: 'memory', label: '记忆', color: C.green },
  { key: 'messages', label: '对话', color: C.orange },
] as const

const levelInk = (lvl: number) => [undefined, C.warn, C.bad][lvl]
const quotaInk = (p: number | undefined, warnAt = WARN_AT) => [undefined, C.warn, C.bad][level(p, warnAt)]
// The context figure's mark: a database, its stacked disks. The footer's Button
// takes text alone (no Svg), so a glyph.
const DB = '⛁'


// The same, short, for the card's narrow columns: 42s, 34m, 2h16m, 3d2h.
function brief(ms: number) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `${h}h${min % 60}m` : `${h}h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d}d${h % 24}h` : `${d}d`
}

// Minutes and seconds in words: 2 小时 16 分, 51 分钟, 42 秒.
function span(ms: number) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min} 分钟`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `${h} 小时 ${min % 60} 分` : `${h} 小时`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`
}

type Figures = {
  now: number
  cx: ContextFill | null
  hit: number | undefined
  sp: Speed | null
  five: Limit | undefined
  week: Limit | undefined
  expiresAt: number | null
  auto: string
  autoAt: number | null
  parts: Breakdown | null
  turn: TurnStats | null
  autoOff: boolean
}

async function figures($: EngineInterface): Promise<Figures> {
  const now = await $.clock.now()
  const open = stillOpen(await read($, limits), now)
  const c = await read($, cache)
  const cx = await read($, context)
  const expiresAt = await read($, cacheExpiresAt)
  const autoAt = await read($, autoCompactAt)
  return {
    now,
    cx,
    hit: c.total > 0 ? (c.read * 100) / c.total : undefined,
    sp: await read($, speed),
    five: open.find(l => l.kind === 'five_hour'),
    week: open.find(l => l.kind === 'seven_day'),
    expiresAt,
    auto: cacheMinutes(autoAt, now),
    autoAt,
    parts: await read($, breakdown),
    turn: await read($, turn),
    autoOff: await read($, autoOff),
  }
}

function desktopTree($: EngineInterface, e: (RenderInput<'BesidePrompt'> | RenderInput<'SessionMode'>) & { surface: 'desktop' }, f: Figures, open: boolean, part: 'chip' | 'card') {
  const { Box, Text, Button } = $.ui.resolve(e)
  const ctxLvl = ctxLevel(f.cx)
  const approx = f.cx?.estimate ? '≈' : ''
  const used = f.cx ? `${approx}${Math.round(f.cx.percent)}%` : '–'
  const hasCache = f.expiresAt !== null
  const cacheLeftMs = hasCache ? (f.expiresAt as number) - f.now : 0
  const tps = f.sp ? Math.round(f.sp.tokensPerSec) : undefined
  const armed = f.autoAt !== null && f.autoAt > f.now
  // Each capsule figure has a hue of its own while it is fine, none of them yellow
  // or red: context blue, the 5-hour quota green, the weekly purple. Any figure
  // that nears its limit takes the theme's warning color, then its error color,
  // so yellow and red always mean the same thing wherever they show.
  const ink = {
    ctx: levelInk(ctxLvl) ?? C.blue,
    hit: f.hit !== undefined && f.hit < 50 ? C.bad : C.green,
    left: f.auto ? C.warn : cacheLeftMs <= CACHE_MARGIN ? C.bad : cacheLeftMs <= CACHE_MARGIN + CACHE_WARN ? C.warn : C.muted,
    five: quotaInk(f.five?.percentUsed) ?? C.green,
    week: quotaInk(f.week?.percentUsed, WEEK_WARN_AT) ?? C.purple,
  }
  // The chip, in the footer left of the model name: a narrow slot that cuts what
  // overflows and draws each button as a pill. So one button, the figures that
  // matter at a glance (context, quota), dots between them; the cache, its
  // countdown, an armed auto compact and speed wait in the card.
  const sep = (k: string) => <Text key={k} color={C.muted}>{' · '}</Text>
  const chip = (
    <Box key="ul-chip" flexDirection="row">
      <Button key="ul-toggle" plain label="用量详情" onPress={() => update($, expanded, v => !v)}>
        <Text key="c" color={ink.ctx}>{`${DB} ${used}`}</Text>
        {sep('s2')}
        <Text key="fk" color={C.muted}>5h </Text>
        <Text key="fv" color={ink.five}>{f.five ? pct(f.five.percentUsed) : '–'}</Text>
        {sep('s3')}
        <Text key="wk" color={C.muted}>7d </Text>
        <Text key="wv" color={ink.week}>{f.week ? pct(f.week.percentUsed) : '–'}</Text>
      </Button>
    </Box>
  )

  // The card, in three parts split by hairlines: the cache, the context with its
  // bar and its four groups, then speed, this turn and when the quota resets.
  // Each part opens on a line with words at both ends; figures stand in columns
  // under small labels, each column marked by a thin bar in its color.
  const body = () => {
    const muted = (key: string, text: string) => <Text key={key} color={C.muted}>{text}</Text>
    const ends = (key: string, left: RenderChildren[], right: RenderChildren[]) => (
      <Box key={key} flexDirection="row" justifyContent="space-between" alignItems="flex-end" gap={1}>
        <Text tabular>{left}</Text>
        <Text tabular wrap="end">{right}</Text>
      </Box>
    )
    const rule = (key: string) => <Box key={key} height={0.08} backgroundColor={C.border} />
    const grid = (key: string, items: { label: string; value: string; color: string }[]) => (
      <Box key={key} flexDirection="row">
        {items.map((it, i) => (
          <Box key={`${key}${i}`} flexDirection="column" width={`${Math.floor(100 / items.length)}%`} paddingLeft={0.9}>
            <Box position="absolute" left={0} top={0.15} bottom={0.15} width={0.22} backgroundColor={it.color} />
            <Text color={C.muted} size="footnote">{it.label}</Text>
            <Text tabular>{it.value}</Text>
          </Box>
        ))}
      </Box>
    )

    // The bar: the share of the window in use, split by group.
    const usedPct = f.cx ? Math.min(100, f.cx.percent) : 0
    const shown = usedPct > 0 ? Math.max(1.5, usedPct) : 0
    const p = f.parts
    const sum = p ? p.system + p.tools + p.memory + p.messages : 0
    const segs: { w: number; color: string }[] = p && sum > 0
      ? GROUPS.map(g => ({ w: (p[g.key] / sum) * shown, color: g.color })).filter(s => s.w > 0)
      : shown > 0 ? [{ w: shown, color: ink.ctx }] : []

    const t = f.turn
    const ttfb = t?.ttfbMin !== undefined && t.ttfbMax !== undefined
      ? t.ttfbMax - t.ttfbMin >= 100 ? `${seconds(t.ttfbMin)}–${seconds(t.ttfbMax)}` : seconds(t.ttfbMax)
      : f.sp ? seconds(f.sp.ttfbMs) : undefined
    const turnMs = t ? (t.endedAt ?? f.now) - t.startedAt : undefined

    // The cache line's right end: an armed auto compact, else when the cache goes.
    const warm = hasCache && cacheLeftMs > CACHE_MARGIN
    const mark = warm ? (cacheLeftMs > CACHE_MARGIN + CACHE_WARN ? ['✓', C.ok] : ['!', C.warn]) : hasCache && cacheLeftMs > 0 ? ['!', C.bad] : null
    const cacheRight = armed
      ? <Text key="r" color={C.warn}>{`${f.auto} 后压缩`}</Text>
      : hasCache
        ? <Text key="r" color={ink.left}>{warm ? `${cacheMinutes((f.expiresAt as number) - CACHE_MARGIN, f.now)} 后过期` : cacheLeftMs > 0 ? '即将过期' : '已过期'}</Text>
        : muted('r', '暂无缓存')
    const resetIn = (l: Limit | undefined) => (l?.resetsAt ? brief(Date.parse(l.resetsAt) - f.now) : '–')

    return [
      ends('cache',
        [<Text key="k" weight="medium">缓存 </Text>, <Text key="v" weight="medium" color={ink.hit}>{pct(f.hit)}</Text>,
          mark ? <Text key="m" color={mark[1]} weight="semibold">{` ${mark[0]}`}</Text> : null],
        [cacheRight]),
      rule('r1'),
      ends('ctx',
        [<Text key="v" weight="semibold" color={ink.ctx}>{used}</Text>, muted('k', ' 已用')],
        [f.cx ? muted('t', `${approx}${tokens(f.cx.tokens)} / ${tokens(f.cx.window)}`) : null]),
      <Box key="bar" flexDirection="row" height={0.3} backgroundColor={C.track}>
        {segs.map((s, i) => <Box key={`b${i}`} width={`${Math.max(1, Math.round(s.w))}%`} backgroundColor={s.color} />)}
      </Box>,
      grid('groups', GROUPS.map(g => ({ label: g.label, value: p ? tokens(p[g.key]) : '–', color: g.color }))),
      rule('r2'),
      ends('speed',
        [muted('k', `首字 ${ttfb ?? '–'}`)],
        [<Text key="v" weight="semibold">{f.sp ? `${f.sp.tokensPerSec.toFixed(1)} tok/s` : '– tok/s'}</Text>]),
      grid('turn', [
        { label: '本轮', value: t && turnMs !== undefined ? brief(turnMs) : '–', color: C.bar },
        { label: '输出', value: t ? tokens(t.outputTokens) : '–', color: C.bar },
        { label: '5h重置', value: resetIn(f.five), color: ink.five },
        { label: '7d重置', value: resetIn(f.week), color: ink.week },
      ]),
    ]
  }

  if (part === 'chip') return chip
  // The card floats: a cell of no width beside the prompt, its card lifted above
  // the message box and flush with its right edge, over the transcript, so it
  // moves nothing; the border and background hide what is under it.
  return (
    <Box key="ul-cell" width={0}>
      {open ? (
        <Box key="ul-card" position="absolute" anchor="above" right={0} bottom={0.3}
          flexDirection="column" borderStyle="round" borderColor={C.border} backgroundColor={C.card}
          paddingX={1.2} paddingY={0.5} gap={0.45} width={30}>
          {body()}
        </Box>
      ) : null}
    </Box>
  )
}

// Terminal: one line of text in the mode slot, context fill included.
async function terminalLine($: EngineInterface, e: RenderInput<'SessionMode'>) {
  const open = stillOpen(await read($, limits), await $.clock.now())
  const five = open.find(l => l.kind === 'five_hour')?.percentUsed
  const week = open.find(l => l.kind === 'seven_day')?.percentUsed
  const now = await $.clock.now()
  const cx = await read($, context)
  const fill = cx?.percent
  const auto = cacheLeft(await read($, autoCompactAt), now)
  const c = await read($, cache)
  const hit = c.total > 0 ? (c.read * 100) / c.total : undefined

  const s = await read($, speed)
  const { Text } = $.ui.resolve(e)
  const item = (label: string, p: number | undefined, toned = true, warnAt = WARN_AT) => (
    <Text tabular>
      <Text dimColor>{label}</Text>
      <Text color={toned ? tone(p, warnAt) : undefined}>{pct(p)}</Text>
    </Text>
  )
  const sep = () => <Text dimColor> · </Text>
  return (
    <Text>
      {item('5h ', five)}
      {sep()}
      {item('7d ', week, true, WEEK_WARN_AT)}
      {sep()}
      {item('ctx ', fill)}
      {auto ? <Text color="warning"> {autoHint(auto)}</Text> : null}
      {sep()}
      {item('cache ', hit, false)}
      <Text dimColor>{s ? ` · ${seconds(s.ttfbMs)} · ${Math.round(s.tokensPerSec)} tok/s` : ' · – tok/s'}</Text>
    </Text>
  )
}

// Ticks once a second while the prompt cache is warm, so its countdown moves.
let ticker: { cancel: () => void } | undefined

async function armCache($: EngineInterface, at: number | null) {
  await update($, cacheExpiresAt, () => at)
  ticker?.cancel()
  ticker = undefined
  if (at === null || at <= (await $.clock.now())) return
  ticker = $.clock.every(1000, async () => {
    if (at <= (await $.clock.now())) {
      ticker?.cancel()
      ticker = undefined
    }
    $.ui.invalidate('ui.render')
  })
}

// What the session is doing, from `session.state`. A session starts idle, and a reload
// while it is busy or waiting raises that state again.
let status: 'busy' | 'waiting' | 'idle' = 'idle'
let autoTimer: { cancel: () => void } | undefined
// True while fireAuto's compaction runs, so a state change it raises keeps the Mac awake.
let compacting = false

// Keep awake: an armed auto compact holds the Mac out of idle sleep until it has run.
// Without this, the Mac idle-sleeps minutes after the last turn, the timer sleeps with
// it, and on waking the cache has expired. `caffeinate -i` stops idle sleep only: the
// display still sleeps, and closing the lid still sleeps the Mac. Its own `-t` ends it
// AWAKE_PAD after the armed time even if this module never comes back to stop it;
// the module unloading ends it too, as it ends every child it spawned.
const AWAKE_PAD = 5 * 60_000
type Awake = { until: number; pid?: string; stopped: boolean }
let awake: Awake | undefined
let isMac: boolean | undefined

async function keepAwake($: EngineInterface, until: number) {
  if (awake && !awake.stopped && awake.until === until) return
  // Claimed before any await, so calls that overlap leave one child, the last one's.
  const hold: Awake = { until, stopped: false }
  const old = awake
  awake = hold
  if (old) await release($, old)
  isMac ??= await $.session
    .machine()
    .then(m => m.sysname === 'Darwin')
    .catch(() => false)
  if (!isMac || hold.stopped) return
  const secs = Math.max(1, Math.ceil((until - (await $.clock.now())) / 1000))
  if (hold.stopped) return
  // The shell prints its pid, then becomes caffeinate under that same pid.
  void (async () => {
    try {
      const child = $.process.spawn({ argv: ['/bin/sh', '-c', 'echo $$; exec /usr/bin/caffeinate -i -t "$0"', String(secs)] })
      for await (const { stream, text } of child) {
        if (stream !== 'stdout' || hold.pid !== undefined) continue
        const pid = text.trim().split(/\s+/)[0]
        if (!pid) continue
        hold.pid = pid
        if (hold.stopped) await kill($, pid)
      }
    } catch {
      // No caffeinate: auto compact still arms, the Mac may just sleep through it.
    }
    if (awake === hold) awake = undefined
  })()
}

async function stopAwake($: EngineInterface) {
  const hold = awake
  awake = undefined
  if (hold) await release($, hold)
}

// A child not started yet never starts; one whose pid has not come yet is killed when it does.
async function release($: EngineInterface, hold: Awake) {
  if (hold.stopped) return
  hold.stopped = true
  if (hold.pid !== undefined) await kill($, hold.pid)
}

async function kill($: EngineInterface, pid: string) {
  if (!/^\d+$/.test(pid)) return
  await $.process.run(['/bin/kill', pid]).catch(() => undefined)
}

// Diagnostics: every arming, disarming and firing of auto compact, with why. Kept in
// $.store across sessions (the last DIAG_KEEP lines, read with /idlecompact log) and
// written to the session's transcript as a dim line (never sent to the model) when it
// matters: a firing, or a test. Auto compact once failed silently for days: every
// exit of fireAuto now says which one it took.
const DIAG_KEY = 'autoCompactDiag'
const DIAG_KEEP = 60
const TEST_DELAY = 5000
const clockText = (ms: number) => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
async function diag($: EngineInterface, text: string, show = false) {
  const now = await $.clock.now()
  const sid = await $.session.id().catch(() => '?')
  const line = `${clockText(now)} [${String(sid).slice(0, 8)}] ${text}`
  try {
    const old = ((await $.store.get(DIAG_KEY)) as string[] | undefined) ?? []
    await $.store.set(DIAG_KEY, [...old, line].slice(-DIAG_KEEP))
  } catch {
    // The store refusing must not stop auto compact itself.
  }
  $.ui.log(`cc-capsule 自动压缩：${text}`, { to: show ? 'transcript' : 'debug' })
}
// Why armAuto armed nothing, for the log.
function whyNot(off: boolean, cx: ContextFill | null, expires: number | null, now: number) {
  if (off) return '本会话已关闭'
  if (status !== 'idle') return `状态是 ${status}`
  if (cx === null) return '还没有上下文读数'
  if (cx.tokens < AUTO_COMPACT_AT) return `上下文 ${tokens(cx.tokens)} 不到 ${tokens(AUTO_COMPACT_AT)}`
  if (expires === null) return '没有缓存过期时间'
  return `缓存只剩 ${span(Math.max(0, expires - now))}`
}
// The time the last armAuto armed, so the log has a line per change, not per call.
let armedLogged: number | null = null

// Cancels any armed auto compact, then arms one if the session is idle, the context is
// at least AUTO_COMPACT_AT, the cache has more than AUTO_COMPACT_LEAD left and
// /idlecompact has not turned it off for this session. Called on
// every change that bears on it; the last call wins.
async function armAuto($: EngineInterface) {
  autoTimer?.cancel()
  autoTimer = undefined
  const now = await $.clock.now()
  const expires = await read($, cacheExpiresAt)
  const cx = await read($, context)
  const off = await read($, autoOff)
  const at =
    !off && status === 'idle' && cx !== null && cx.tokens >= AUTO_COMPACT_AT && expires !== null && expires - now > AUTO_COMPACT_LEAD
      ? expires - AUTO_COMPACT_LEAD
      : null
  await update($, autoCompactAt, () => at)
  if (at !== armedLogged) {
    if (at !== null) await diag($, `已设定 ${clockText(at)} 压缩（上下文 ${tokens(cx?.tokens ?? 0)}，缓存 ${expires === null ? '?' : clockText(expires)} 过期）`)
    else if (armedLogged !== null) await diag($, `取消定时：${whyNot(off, cx, expires, now)}`)
    armedLogged = at
  }
  if (at === null) {
    if (!compacting) await stopAwake($)
    return
  }
  await keepAwake($, at + AWAKE_PAD)
  const timer = $.clock.after(at - now, () => fireAuto($, timer))
  autoTimer = timer
}

// The armed time has come: compact if it still holds (the Mac may have slept past the
// expiry, a turn may have begun), then say what it came to.
async function fireAuto($: EngineInterface, timer: { cancel: () => void }) {
  if (autoTimer !== timer) {
    await diag($, '到点但定时器已被替换，跳过', true)
    return
  }
  autoTimer = undefined
  armedLogged = null
  await update($, autoCompactAt, () => null)
  const now = await $.clock.now()
  const expires = await read($, cacheExpiresAt)
  const cx = await read($, context)
  const off = await read($, autoOff)
  if (off || status !== 'idle' || cx === null || cx.tokens < AUTO_COMPACT_AT || expires === null || expires <= now) {
    const why = expires !== null && expires <= now ? '缓存已过期（电脑可能睡过了）' : whyNot(off, cx, expires, now)
    await diag($, `到点未压缩：${why}`, true)
    await stopAwake($)
    return
  }
  await diag($, `到点，开始压缩（上下文 ${tokens(cx.tokens)}，缓存还剩 ${span(expires - now)}）`, true)
  await runCompact($, cx.tokens)
}

// The compaction itself, for fireAuto and /idlecompact test: says what came of it,
// a veto's reason or the error, instead of swallowing either.
// The desktop app (and any SDK or -p host) runs the session headless, where
// `$.session.compact()` rejects: compaction there runs as a turn, a /compact prompt.
// So after that rejection the mod runs /compact itself, as the person would type it,
// and remembers to go that way at once for the rest of the session.
let compactByCommand = false
const isHeadlessRefusal = (msg: string) => /headless|\/compact prompt/i.test(msg)

// What /compact prints when it compacted nothing ("Not enough messages to compact.",
// an error): the run then is no compaction, and the log must not call it one.
const compactDeclined = (text: string) => /not enough|nothing to compact|cannot|can't|unable|fail|error/i.test(text)

async function compactAsCommand($: EngineInterface, beforeTokens: number) {
  const r = await $.command.run({ command: 'compact', args: '' })
  const said = (r.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  if (said && compactDeclined(said)) {
    await diag($, `/compact 没有压缩：${said}`, true)
    $.ui.toast(`自动 compact 未执行：${said}`)
    return
  }
  // The compaction rewrote the conversation: onCache sees the cache drop its recache
  // figure and counts again; count now as well, in case that has already passed.
  await recount($)
  const after = (await read($, context))?.tokens
  const from = beforeTokens > 0 ? tokens(beforeTokens) : '?'
  await diag($, `已用 /compact 压缩：${from} → ${after ? tokens(after) : '?'}${said ? `（${said}）` : ''}`, true)
  $.ui.toast(after && beforeTokens > 0 && after < beforeTokens ? `已自动 compact：${tokens(beforeTokens)} → ${tokens(after)}` : '已自动 compact')
}

async function runCompact($: EngineInterface, beforeTokens: number) {
  compacting = true
  try {
    if (compactByCommand) {
      await compactAsCommand($, beforeTokens)
      return
    }
    let r: Awaited<ReturnType<EngineInterface['session']['compact']>>
    try {
      r = await $.session.compact()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!isHeadlessRefusal(msg)) throw err
      compactByCommand = true
      await diag($, '这个会话不能直接压缩（headless），改用 /compact 命令')
      await compactAsCommand($, beforeTokens)
      return
    }
    if ('skip' in r && r.skip !== undefined) {
      await diag($, `压缩被否决：${r.skip}`, true)
      $.ui.toast(`自动 compact 被否决：${r.skip}`)
      return
    }
    const before = ('tokensBefore' in r && r.tokensBefore) || beforeTokens
    // Count now: the hooks that would have may have been passed by.
    await recount($, ('tokensAfter' in r && r.tokensAfter) || undefined)
    const after = (await read($, context))?.tokens
    await diag($, `压缩完成：${tokens(before)} → ${after ? tokens(after) : '?'}`, true)
    $.ui.toast(after && after < before ? `已自动 compact：${tokens(before)} → ${tokens(after)}` : '已自动 compact')
  } catch (err) {
    // A turn began as it fired, or the engine refused: the next idle arms it again.
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    await diag($, `压缩出错：${msg}`, true)
    $.ui.toast(`自动 compact 失败：${msg.slice(0, 80)}`)
  } finally {
    compacting = false
    // Done: let the Mac sleep again, unless the compaction left enough to arm anew.
    if (autoTimer === undefined) await stopAwake($)
  }
}

// The context's in-use rows by group, for the card's strip and columns.
type Usage = Awaited<ReturnType<EngineInterface['session']['usage']>>
function groupsOf(u: Usage): Breakdown | null {
  const rows = u.context.breakdown?.categories.filter(c => c.kind === 'used')
  if (!rows?.length) return null
  const b: Breakdown = { system: 0, tools: 0, memory: 0, messages: 0 }
  for (const r of rows) {
    const g = r.id === 'messages' ? 'messages' : r.id === 'memory_files' ? 'memory'
      : r.id === 'mcp_tools' || r.id === 'mcp_instructions' || r.id === 'custom_agents' || r.id === 'skills' ? 'tools' : 'system'
    b[g] += r.tokens
  }
  return b
}

async function refreshBreakdown($: EngineInterface) {
  const b = groupsOf(await $.session.usage({ breakdown: 'summary' }))
  if (b) await update($, breakdown, () => b)
}

// The context after a compaction, counted locally until the next response
// reports the real fill.
async function recount($: EngineInterface, fallback?: number) {
  const u = await $.session.usage({ breakdown: 'summary' })
  const b = groupsOf(u)
  if (b) await update($, breakdown, () => b)
  const used = u.context.breakdown?.categories.filter(c => c.kind === 'used').reduce((n, c) => n + c.tokens, 0)
  const n = used || fallback
  const window = u.context.window
  if (n && window) {
    await update($, context, cx => {
      const before = cx?.estimate ? cx.before : cx?.tokens
      return { tokens: n, window, percent: (n * 100) / window, estimate: true, before }
    })
  }
  await armAuto($)
}

// The built-in cc-plugin-sec-default runs above this mod and sends session.compact
// and session.append on past it, so a /compact reaches neither hook (and hooking
// them only earns a "hook was skipped" notice each time). This mod hooks neither. What does reach
// it is the prompt cache: the engine drops `recacheTokens` when the conversation is
// rewritten (a compaction, cleared tool results) until the next response. Seeing it go
// from a figure to none is the sign to count the context again.
let recacheSeen: number | undefined

async function onCache($: EngineInterface, pc: { recacheTokens?: number } | undefined) {
  if (pc === undefined) return
  const was = recacheSeen
  recacheSeen = pc.recacheTokens
  if (was !== undefined && pc.recacheTokens === undefined) await recount($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // A reload starts here too: pick up the cache's current expiry at once.
    const usage = await $.session.usage()
    await armCache($, usage.promptCache?.expiresAt ?? null)
    recacheSeen = usage.promptCache?.recacheTokens
    // The engine's figure is the last response's: stale after a compaction, so a
    // reload keeps the estimate counted then.
    const fill = contextFill(usage.context)
    if (fill && !(await read($, context))?.estimate) await update($, context, () => fill)
    const saved = (await $.store.get(STORE_KEY)) as Limit[] | undefined
    if (saved && (await read($, limits)).length === 0) {
      const open = stillOpen(saved, await $.clock.now())
      await update($, limits, () => open)
    }
    await $.command.register({
      name: 'idlecompact',
      description: '本会话的自动压缩：off 关闭，on 打开，log 看日志，test 试压缩一次；不带参数看状态',
    })
    await armAuto($)
    return next(e)
  })

  // /idlecompact [on|off]: auto compact for this session alone; a new session starts on.
  on('command.run', { command: 'idlecompact' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (['off', '关', '关闭'].includes(arg)) {
      await update($, autoOff, () => true)
      await armAuto($)
      return { text: '本会话的自动压缩已关闭（新会话默认打开）。/idlecompact on 可重新打开。' }
    }
    if (['on', '开', '打开'].includes(arg)) {
      await update($, autoOff, () => false)
      await armAuto($)
      const at = await read($, autoCompactAt)
      const now = await $.clock.now()
      return { text: at ? `本会话的自动压缩已打开：空闲 ${span(at - now)}后压缩。` : `本会话的自动压缩已打开：空闲、上下文到 ${tokens(AUTO_COMPACT_AT)} 且缓存还剩 10 分钟以上时，在倒计时到 0 时压缩。` }
    }
    // /idlecompact log: the last lines of the diagnostics, across sessions.
    if (arg === 'log' || arg === '日志') {
      const lines = ((await $.store.get(DIAG_KEY)) as string[] | undefined) ?? []
      return { text: lines.length ? `自动压缩日志（最近 ${Math.min(lines.length, 25)} 条）：\n${lines.slice(-25).join('\n')}` : '自动压缩日志为空。' }
    }
    // /idlecompact test: compacts THIS session TEST_DELAY from now, past the context and
    // cache checks, by the same call fireAuto makes, and logs what it came to. Only the
    // idle check stays: the engine refuses a compaction while a turn runs.
    if (arg === 'test' || arg === '测试') {
      const t = $.clock.after(TEST_DELAY, async () => {
        if (status !== 'idle') {
          await diag($, `测试：到点时状态是 ${status}，未压缩`, true)
          return
        }
        // A fresh session may have no reading yet: count it, so the log has a "before".
        if ((await read($, context)) === null) await recount($).catch(() => undefined)
        const cx = await read($, context)
        await diag($, `测试：开始压缩（上下文 ${cx ? tokens(cx.tokens) : '?'}）`, true)
        await runCompact($, cx?.tokens ?? 0)
      })
      void t
      return { text: `${TEST_DELAY / 1000} 秒后用自动压缩的同一个调用压缩本会话，结果会显示在对话里，也可以用 /idlecompact log 查看。` }
    }
    if (arg) return { text: '用法：/idlecompact off 关闭，on 打开，log 看日志，test 立刻试一次压缩；不带参数看状态。' }
    if (await read($, autoOff)) return { text: '本会话的自动压缩：已关闭。/idlecompact on 可重新打开。' }
    const at = await read($, autoCompactAt)
    const now = await $.clock.now()
    return { text: at ? `本会话的自动压缩：已打开，空闲 ${span(at - now)}后压缩。` : `本会话的自动压缩：已打开，上下文到 ${tokens(AUTO_COMPACT_AT)} 且空闲时，在缓存倒计时到 0 时压缩。` }
  })

  on('session.state', async ($, e, next) => {
    const was = status
    status = e.status
    const now = await $.clock.now()
    // A turn: from leaving idle to coming back to it.
    if (was === 'idle' && status === 'busy') await update($, turn, () => ({ startedAt: now, requests: 0, outputTokens: 0 }))
    if (status === 'idle') {
      await update($, turn, t => (t && t.endedAt === undefined ? { ...t, endedAt: now } : t))
      await refreshBreakdown($)
    }
    if (status === 'idle') await onCache($, (await $.session.usage()).promptCache)
    await armAuto($)
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits') && e.rateLimits.length > 0) {
      const list = [...e.rateLimits]
      await update($, limits, () => list)
      await $.store.set(STORE_KEY, list)
    }
    if (e.changed.includes('promptCache')) {
      await armCache($, e.promptCache?.expiresAt ?? null)
    }
    if (e.changed.includes('context')) {
      const fill = contextFill(e.context)
      // A reading as large as the context before the compaction is the old one
      // (the summary request's, say): keep the estimate until a real one comes.
      await update($, context, cx => (cx?.estimate && cx.before !== undefined && fill && fill.tokens >= cx.before ? cx : fill))
    }
    if (e.changed.includes('promptCache')) await onCache($, e.promptCache)
    if (e.changed.includes('context') || e.changed.includes('promptCache')) await armAuto($)
    return next(e)
  })

  // Per main-conversation request: cache hit totals, time to first token and
  // output speed. Hit rate is cache-read tokens over all input tokens.
  on('turn.step', async function* ($, e, next) {
    const isMain = e.agentId === undefined
    const startedAt = await $.clock.now()
    let firstAt: number | undefined
    const stream = next(e)
    let step = await stream.next()
    while (!step.done) {
      const chunk = step.value
      if (isMain && firstAt === undefined && chunk.kind !== 'engine' && chunk.kind !== 'stop') {
        firstAt = await $.clock.now()
      }
      yield chunk
      step = await stream.next()
    }
    const r = step.value
    const u = r.usage
    if (isMain && u) {
      const total = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      if (total > 0) {
        await update($, cache, c => ({ read: c.read + u.cache_read_input_tokens, total: c.total + total }))
      }
      const ttfb = firstAt === undefined ? undefined : firstAt - startedAt
      await update($, turn, t => {
        const base = t && t.endedAt === undefined ? t : { startedAt, requests: 0, outputTokens: 0 }
        return {
          ...base,
          requests: base.requests + 1,
          outputTokens: base.outputTokens + u.output_tokens,
          ttfbMin: ttfb === undefined ? base.ttfbMin : Math.min(base.ttfbMin ?? ttfb, ttfb),
          ttfbMax: ttfb === undefined ? base.ttfbMax : Math.max(base.ttfbMax ?? ttfb, ttfb),
        }
      })
      // Speed only from a response long enough to measure fairly.
      const genMs = firstAt === undefined ? 0 : (await $.clock.now()) - firstAt
      if (firstAt !== undefined && genMs >= 300 && u.output_tokens >= 20) {
        const measured: Speed = { ttfbMs: firstAt - startedAt, tokensPerSec: (u.output_tokens * 1000) / genMs }
        await update($, speed, () => measured)
      }
    }
    return r
  })

  // Desktop: the open card floats above the message box from a cell beside the
  // prompt. A cell takes no Button, so the capsule in the footer toggles it.
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (e.surface !== 'desktop' || e.plugin !== 'cc-capsule') return next(e)
    if ((await read($, expanded)) !== true) return next(e)
    return desktopTree($, { ...e, surface: 'desktop' }, await figures($), true, 'card')
  })

  // The mode slot at the right of the prompt footer: on the desktop, left of the
  // model name, the capsule; on the terminal, one line of text.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    if (e.surface === 'desktop') {
      const chip = desktopTree($, { ...e, surface: 'desktop' }, await figures($), (await read($, expanded)) === true, 'chip')
      const beneath = await next(e)
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="row" alignItems="center">
          {chip}
          {e.props.modes.length > 0 ? <Text color={C.muted}> · </Text> : null}
          {beneath}
        </Box>
      )
    }
    const line = await terminalLine($, e)
    const beneath = await next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        {line}
        {e.props.modes.length > 0 ? <Text dimColor> · </Text> : null}
        {beneath}
      </Box>
    )
  })
}
