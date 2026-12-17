import { expect, mock, test } from 'claude-code/testing'

const run = ($: any, args: string) =>
  $.command.run({
    command: 'profile',
    args,
    origin: { kind: 'plugin', name: 'profile' },
    presentation: { isFullscreen: false, columns: 80 },
  }).then((r: any) => r.text as string)

const creds = (tok: string) => JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: `r-${tok}` } })
const unhex = (h: string) => new TextDecoder().decode(new Uint8Array(h.match(/../g)!.map(b => parseInt(b, 16))))
const hex = (s: string) => Array.from(new TextEncoder().encode(s), b => b.toString(16).padStart(2, '0')).join('')
const LIVE = 'Claude Code-credentials|me'
const CONFIG = '/home/u/.claude.json'
const ADD_HASH = '0123abcd' // what shasum prints for the add folder's path
const ADD_KEY = `Claude Code-credentials-${ADD_HASH}` // its Keychain entry
const ADD_CONFIG = '/home/u/.claude/profile-add/.claude.json'
const command = ($: any, name: string, args = '') =>
  $.command.run({ command: name, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as any)

/** A fake Keychain behind `security`, and ~/.claude.json, starting logged in as me@x. */
function stage(on: any, answers: string[] = []) {
  const keychain: Record<string, string> = { 'Claude Code-credentials|me': creds('t-main') }
  const files: Record<string, string> = { '/home/u/.claude.json': JSON.stringify({ theme: 'dark', oauthAccount: { emailAddress: 'me@x' } }) }
  const env: Record<string, string | undefined> = { HOME: '/home/u', USER: 'me' }
  const argvs: string[] = []
  const remote: string[] = []
  const panes = new Set<string>()
  on('command.run', { command: 'remote-control' }, () => (remote.push('run'), { text: '' }))
  const surfaces = ['terminal']
  on('session.surfaces', () => ({ value: surfaces }))
  on('ui.status', () => ({ value: undefined }))
  const toasts: string[] = []
  on('ui.toast', (_$: any, e: any) => (toasts.push(e.text), { value: undefined }))
  const model = { id: 'claude-opus-5-5' }
  on('session.model', () => ({ value: model.id }))
  on('turn.complete', () => ({ text: '' }))
  const rateLimits: { kind: string; percentUsed: number }[] = []
  const context: { tokens?: number; window: number; percent?: number } = { tokens: 216_300, window: 1_000_000, percent: 22 }
  on('session.usage', () => ({ value: { startedAt: 0, context, rateLimits } }))
  on('env.get', (_$: any, e: any) => ({ value: env[e.name] }))
  // On a Team plan, Claude Code's security default refuses a plugin the credential variables.
  on('env.set', (_$: any, e: any) => (session.isTeamPlan && /^ANTHROPIC_/.test(e.name)
    ? { deny: `env (managed): ${e.name} is not for plugins outside policy to change` }
    : ((env[e.name] = e.value), { value: undefined })))
  const store: Record<string, unknown> = {}
  on('store.get', (_$: any, e: any) => ({ value: e.key in store ? structuredClone(store[e.key]) : undefined }))
  on('store.set', (_$: any, e: any) => ((store[e.key] = structuredClone(e.value)), { value: undefined }))
  on('store.delete', (_$: any, e: any) => (delete store[e.key], { value: undefined }))
  const session = {
    id: 'sess-1',
    isAuthorizeBroken: false, // the engine handing out no credential
    isKeychainBroken: false,
    isDeleteBroken: false,
    isHexForNonAscii: false, // `security -w` prints a password holding a non-ASCII byte as hex
    isUnameBlocked: false, // a guard plugin refusing the run, say
    loginPid: '', // what starting `claude auth login` prints: none, so an add waits out its 10 minutes
    isLoginRunning: true, // what `ps` says of it
    readFailures: 0, // Keychain reads that fail (locked, no prompt allowed)
    dumpFailures: 0, // Keychain listings that fail
    tornReads: 0, // reads of ~/.claude.json that catch another window mid-write
    dumpDelayMs: 0,
    unreadable: new Set<string>(), // paths fs.read refuses (over 4 MiB, mid-write)
    failWrite: new Set<string>(), // paths whose next fs.write is refused
    usageStatus: {} as Record<string, number>, // a credential the usage endpoint answers with this status
    holds: {} as Record<string, { reached: () => void; shut: Promise<void> }>, // usage reads held till opened
    renewals: {} as Record<string, string>, // the token endpoint: a refresh token it takes once, and the access token it hands back
    isLockHeld: false, // another process holds Claude Code's refresh lock
    isTeamPlan: false, // the login is a Team or Enterprise seat
    loginDir: undefined as string | undefined, // the CLAUDE_CONFIG_DIR a running `claude auth login` writes to
    transcript: [] as string[], // this session's transcript lines
  }
  on('session.id', () => ({ value: session.id }))
  /** An entry Claude Code writes in the transcript as a goal is set, judged, met or cleared. */
  const goalStatus = (a: object) => session.transcript.push(JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', ...a } }))
  on('command.run', { command: 'goal' }, (_$: any, e: any) => {
    const arg = e.args.trim()
    if (arg) goalStatus({ met: /^(clear|stop|off|reset|none|cancel)$/i.test(arg), sentinel: true, condition: arg })
    return { text: '' }
  })
  // Claude Code's order: ANTHROPIC_AUTH_TOKEN, then an approved ANTHROPIC_API_KEY, then the login.
  on('session.authorize', () => {
    if (session.isAuthorizeBroken) return { value: null }
    const approved: string[] = JSON.parse(files['/home/u/.claude.json']!).customApiKeyResponses?.approved ?? []
    const isKey = !env.ANTHROPIC_AUTH_TOKEN && !!env.ANTHROPIC_API_KEY && approved.includes(env.ANTHROPIC_API_KEY.slice(-20))
    return { value: { handle: isKey ? 'key' : env.ANTHROPIC_AUTH_TOKEN ?? 't-main', kind: isKey ? 'api-key' : 'bearer' } }
  })
  // The plan's usage endpoint, answering for the credential the session sends.
  const plan: Record<string, Record<string, { utilization: number; resets_at?: string }>> = {}
  on('http.fetch', async (_$: any, e: any) => {
    if (e.url === 'https://platform.claude.com/v1/oauth/token') { // refresh tokens rotate: each renews once, any other is refused
      const sent = JSON.parse(e.init.body)
      const tok = sent.grant_type === 'refresh_token' && sent.client_id && !e.init.auth ? session.renewals[sent.refresh_token] : undefined
      delete session.renewals[sent.refresh_token]
      return { value: tok ? { status: 200, ok: true, headers: {}, text: JSON.stringify({ access_token: tok, refresh_token: `r-${tok}`, expires_in: 28_800 }) }
        : { status: 400, ok: false, headers: {}, text: '{"error":"invalid_grant"}' } }
    }
    const cred = e.init?.auth ?? e.init?.headers?.Authorization?.replace(/^Bearer /, '') // the engine's handle, or a token the plugin sends itself
    const hold = session.holds[cred]
    if (hold) {
      delete session.holds[cred]
      hold.reached()
      await hold.shut
    }
    const status = session.usageStatus[cred]
    if (status) return { value: { status, ok: false, headers: {}, text: '' } }
    const body = e.url === 'https://api.anthropic.com/api/oauth/usage' ? plan[cred] ?? {} : undefined // a login it takes, with no windows to report
    return { value: body ? { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } : { status: 401, ok: false, headers: {}, text: '' } }
  })
  on('ui.open', (_$: any, e: any) => (panes.add(e.id), { value: { isPlaced: true } }))
  on('ui.close', (_$: any, e: any) => (panes.delete(e.id), { value: undefined }))
  on('session.start', (_$: any, e: any) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { name: 'profile' } }))
  on('session.measure', (_$: any, e: any) => ({ changed: e.changed }))
  const clock = mock.clock(on)
  on('fs.read', (_$: any, e: any) => {
    if (e.path === CONFIG && session.tornReads > 0) return (session.tornReads--, { value: files[e.path]!.slice(0, 20) })
    return e.path in files && !session.unreadable.has(e.path) ? { value: files[e.path] } : { deny: 'ENOENT' }
  })
  on('fs.write', (_$: any, e: any) => (session.failWrite.delete(e.path) ? { deny: 'ENOSPC' } : ((files[e.path] = e.text), { value: undefined })))
  on('process.run', async (_$: any, e: any) => {
    const a: string[] = e.argv
    argvs.push(a.join(' '))
    const out = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (a[0] === 'uname') return session.isUnameBlocked ? { deny: 'refused' } : out('Darwin\n')
    if (a[0] === 'sh' && a[2]!.includes('auth login')) return ((session.loginDir = a[5]), out(session.loginPid))
    if (a[0] === 'sh' && a[2]!.includes('shasum')) return out(`${ADD_HASH}${'0'.repeat(56)}  -\n`)
    if (a[0] === 'rm' && a[1] === '-rf') {
      for (const p of Object.keys(files)) if (p.startsWith(`${a[2]}/`)) delete files[p]
      if (a[2] === session.loginDir) session.loginDir = undefined
    }
    if (a[0] === 'ps') return out(session.isLoginRunning ? 'node /usr/local/bin/claude auth login\n' : '')
    if (a[0] === 'security' && a.includes('-w') && session.readFailures > 0) return (session.readFailures--, out('', 36))
    if (a[0] === 'sh' && a[2]!.includes('dump-keychain')) {
      if (session.dumpFailures > 0) return (session.dumpFailures--, out('', 1))
      if (session.dumpDelayMs) await clock.sleep(session.dumpDelayMs)
      return out(Object.keys(keychain).filter(k => k.startsWith('cc-swap-login|')).map(k => `    "acct"<blob>="${k.split('|')[1]}"`).join('\n'))
    }
    if (a[0] === 'sh' && a[4] === '/home/u/.claude/.oauth_refresh.lock') return out('', session.isLockHeld ? 1 : 0)
    if (a[0] === 'sh' && a[2]!.includes('goal_status')) // grep over ~/.claude/projects/*/<id>.jsonl
      return out(a[4] === '/home/u/.claude/projects' && a[5] === session.id ? session.transcript.filter(l => l.includes(a[6]!) && l.includes('goal_status')).slice(-20).join('\n') : '')
    if (a[0] === 'sh' && a[6] === '"type":"session-owner"') return out(session.transcript.filter(l => l.includes(a[6]!)).slice(-1).join('\n'))
    if (a[0] !== 'security') return out('')
    if (a[1] === '-i') {
      if (session.isKeychainBroken) return out('', 1)
      const [, s, acct, hex] = /-s "([^"]+)" -a "([^"]+)" -X (\w+)/.exec(e.init.stdin)!
      keychain[`${s}|${acct}`] = unhex(hex!)
      return out('')
    }
    const s = a[a.indexOf('-s') + 1]
    const acct = a.includes('-a') ? a[a.indexOf('-a') + 1] : undefined
    const key = Object.keys(keychain).find(k => k.startsWith(`${s}|`) && (!acct || k === `${s}|${acct}`))
    if (a[1] === 'delete-generic-password') return session.isDeleteBroken ? out('', 51) : key ? (delete keychain[key], out('')) : out('', 44)
    if (!key) return out('', 44)
    const v = keychain[key]!
    if (a.includes('-w')) return out(session.isHexForNonAscii && /[^\x20-\x7e]/.test(v) ? hex(v) : v)
    return out(`attributes:\n    "acct"<blob>="${key.split('|')[1]}"\n`)
  })
  const asked: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_$: any, e: any) => {
    asked.push(e.questions[0].question)
    const ans = answers.shift()
    if (ans === undefined) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [e.questions[0].question]: ans } } }
  })
  /** What `claude auth login` would do once the browser sign-in finishes: in an add's folder while one runs, else (a /login) the shared login. */
  const signIn = (tok: string, email: string) => {
    if (session.loginDir) {
      keychain[`${ADD_KEY}|me`] = creds(tok)
      files[`${session.loginDir}/.claude.json`] = JSON.stringify({ oauthAccount: { emailAddress: email } })
      return
    }
    keychain['Claude Code-credentials|me'] = creds(tok)
    files['/home/u/.claude.json'] = JSON.stringify({ ...JSON.parse(files['/home/u/.claude.json']!), oauthAccount: { emailAddress: email } })
  }
  const liveEmail = () => JSON.parse(files['/home/u/.claude.json']!).oauthAccount.emailAddress
  const liveToken = () => JSON.parse(keychain[LIVE]!).claudeAiOauth.accessToken
  /** Every saved account's access token, by name. */
  const tokens = () => Object.fromEntries(Object.entries(keychain).filter(([k]) => k.startsWith('cc-swap-login|') && !k.endsWith('|api'))
    .map(([k, v]) => [k.split('|')[1], JSON.parse(JSON.parse(v).creds).claudeAiOauth.accessToken]))
  /** Holds the next usage read with `handle` till `open()`; `reached` resolves once it's in flight. */
  const holdUsage = (handle: string) => {
    let open!: () => void
    let reached!: () => void
    const shut = new Promise<void>(r => (open = r))
    const isReached = new Promise<void>(r => (reached = r))
    session.holds[handle] = { reached, shut }
    return { reached: isReached, open }
  }
  return { keychain, env, argvs, signIn, liveEmail, liveToken, tokens, clock, files, remote, surfaces, rateLimits, panes, plan, context, session, toasts, asked, model, holdUsage, store, goalStatus }
}

test('add captures a full login and puts the current one back; switching moves this session alone', async ($, on) => {
  const { keychain, env, argvs, signIn, liveEmail, clock } = stage(on)

  expect(await run($, 'add work')).toContain('✓ Sign-in for work opened')
  expect(argvs.some(a => a.includes('claude auth login'))).toBe(true)
  expect(argvs.some(a => a.includes('t-main'))).toBe(false) // secrets go on stdin, never argv
  expect(await run($, 'list')).toContain('○ work  sign-in pending')

  signIn('t-work', 'w@x')
  await clock.advance(3000)
  expect(keychain['Claude Code-credentials|me']).toBe(creds('t-main')) // main is live again
  expect(liveEmail()).toBe('me@x')
  expect(await run($, 'list')).toBe(
    'Accounts\n● main  me@x · active\n○ work  w@x\n\n/profile <name> switch · /profile add <name> · /profile remove <name>',
  )

  expect(await run($, 'work')).toBe('✓ Switched to work (w@x)\nOnly this session moves, from your next message: other windows keep theirs, and new ones open on work.')
  expect(keychain['Claude Code-credentials|me']).toBe(creds('t-main')) // the shared login stays main's
  expect(liveEmail()).toBe('me@x')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')

  expect(await run($, 'main')).toContain('✓ Switched to main (me@x)')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-main') // the shared login's account, as a token still: Claude Code takes the session for the same sender

  expect(await run($, 'main')).toBe('✓ Already on main')
  expect(await run($, 'remove main')).toContain('main is the shared login')
  await run($, 'work')
  expect(await run($, 'remove work')).toContain('work is the account this session uses')
  await run($, 'main')
  expect(await run($, 'remove work')).toBe('✓ Removed work')
  expect(keychain['cc-swap-login|work']).toBeUndefined()
  expect(await run($, 'nope')).toContain('No account nope')
  expect(await run($, 'add')).toContain('Usage')
})

test('/profile alone: Add account… asks subscription or API credit, then runs that add', async ($, on) => {
  const { signIn, clock, panes, asked } = stage(on, ['Add account…', 'API credit (Console key)', 'Add account…', 'Subscription account (Pro, Max, Team)', 'home'])
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)

  expect(await run($, '')).toContain('Paste your Console API key') // as /profile add api
  expect(panes.has('profile-api-key')).toBe(true)
  expect(await run($, '')).toContain('✓ Sign-in for home opened') // as /profile add home
  expect(asked.filter(q => q === 'Add which kind of account?')).toHaveLength(2)
  expect(asked.at(-1)).toBe('Name for the new account?')
})

test("a session that has sent a token stays on one: back on the shared login's account, it sends that account's", async ($, on) => {
  const { env, signIn, clock } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  await run($, 'work')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
  await run($, 'main')
  expect([env.ANTHROPIC_AUTH_TOKEN, env.CLAUDE_PROFILE_USING]).toEqual(['t-main', 'main'])
})

test('a switch writes no login: the shared one, its MCP sign-ins, ~/.claude.json and the saved accounts stay as they were', async ($, on) => {
  const { keychain, files, env, signIn, clock } = stage(on)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  keychain[LIVE] = JSON.stringify({ ...JSON.parse(creds('t-main')), mcpOAuth: { linear: 'm1' } })
  const was = JSON.stringify([keychain, files[CONFIG]])
  expect(await run($, 'work')).toContain('✓ Switched to work')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
  expect(await run($, 'main')).toContain('✓ Switched to main')
  expect(JSON.stringify([keychain, files[CONFIG]])).toBe(was)
})

test('per process: a /clear keeps the switch, and another window making a login live does not relabel this session', async ($, on) => {
  const { keychain, env, signIn, clock, session } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  await run($, 'work')
  session.id = 'sess-2' // /clear: a new session id, no session.start
  expect(await run($, 'work')).toBe('✓ Already on work')
  const work = JSON.parse(keychain['cc-swap-login|work']!)
  keychain['cc-swap-login|work'] = JSON.stringify({ ...work, creds: creds('t-work-2') }) // another window on work renewed it
  await clock.advance(60_000)
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work-2') // still followed
  signIn('t-home', 'h@x') // another window's /login made another account the shared login
  expect(await run($, 'list')).toContain('● work  w@x · active') // this session still sends work's token
  expect(await run($, 'main')).toContain('✓ Switched to main')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-main') // main isn't the shared login now: this session holds its token
})

test("a window not switched shows the shared login, whichever it is now; /profile to its old one then holds that one's token", async ($, on) => {
  const s = stage(on)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  s.env.CLAUDE_PROFILE_STARTED_ON = 'main' // set by a version before 0.5.0
  await start($) // the plugin reloaded: the process environment stays
  s.signIn('t-work', 'w@x') // a window still on 0.4 switched the shared login to work
  expect(await run($, 'list')).toContain('● work  w@x · active') // what this window sends now
  expect(await run($, 'main')).toContain('✓ Switched to main') // not "Already on main"
  expect([s.env.ANTHROPIC_AUTH_TOKEN, s.liveToken()]).toEqual(['t-main', 't-work'])
})

const MARK = '/home/u/.claude/profile-adding.json'

test('an add is marked for every window till it ends: saved, given up after 10 minutes, or removed', async ($, on) => {
  const { keychain, env, files, signIn, clock, toasts } = stage(on)
  const marked = () => JSON.parse(files[MARK] ?? '{}').name
  await run($, 'add work')
  expect([marked(), env.CLAUDE_PROFILE_ADDING]).toEqual(['work', 'work'])
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  expect([marked(), env.CLAUDE_PROFILE_ADDING]).toEqual([undefined, undefined])

  await run($, 'add home')
  await clock.advance(600_000) // no sign-in
  expect(toasts.at(-1)).toContain('No new sign-in for home in 10 minutes')
  expect([marked(), env.CLAUDE_PROFILE_ADDING]).toEqual([undefined, undefined])

  expect(await run($, 'add home')).toContain('✓ Sign-in for home opened')
  expect(await run($, 'remove home')).toBe('✓ Removed home')
  expect(marked()).toBeUndefined()
  signIn('t-home', 'h@x') // finished anyway: its watch has stopped
  await clock.advance(3000)
  expect(keychain['cc-swap-login|home']).toBeUndefined()
})

test("another window adding: no second add here, and its sign-in never moves this window's login", async ($, on) => {
  const { files, remote, signIn, clock, argvs, session, liveEmail } = stage(on)
  files['/home/u/.claude/settings.json'] = '{"remoteControlAtStartup":true}'
  await start($)
  files[MARK] = JSON.stringify({ name: 'work', until: clock.now() + 600_000 })
  expect(await run($, 'add home')).toContain('The sign-in for work isn\'t finished')
  expect(argvs.some(a => a.includes('claude auth login'))).toBe(false)
  session.loginDir = '/home/u/.claude/profile-add' // that window's `claude auth login`
  signIn('t-work', 'w@x')
  await clock.advance(5500)
  expect([remote.length, liveEmail()]).toEqual([0, 'me@x'])
})

test('a plugin reload mid-add (module state gone, the process environment kept) watches for the sign-in again', async ($, on) => {
  const { keychain, env, files, signIn, liveEmail, clock, session } = stage(on)
  // What /profile add left before the reload: main saved, the marker, this process's mark, its sign-in running.
  keychain['cc-swap-login|main'] = JSON.stringify({ creds: creds('t-main'), oauthAccount: { emailAddress: 'me@x' } })
  files[MARK] = JSON.stringify({ name: 'work', until: clock.now() + 600_000 })
  env.CLAUDE_PROFILE_ADDING = 'work'
  session.loginDir = '/home/u/.claude/profile-add'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(await run($, 'list')).toContain('○ work  sign-in pending')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  expect(JSON.parse(keychain['cc-swap-login|work']!).creds).toBe(creds('t-work'))
  expect(liveEmail()).toBe('me@x') // the shared login never moved
  expect(env.CLAUDE_PROFILE_ADDING).toBeUndefined()
  expect([keychain[`${ADD_KEY}|me`], files[ADD_CONFIG]]).toEqual([undefined, undefined]) // the sign-in's copy cleared
})

test('plan usage is kept per account; a switched one reads its own from the plan, not the reading of the login the session started on', async ($, on) => {
  const { signIn, clock, plan, files } = stage(on)
  const measure = (five: number, seven: number) =>
    $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: five }, { kind: 'seven_day', percentUsed: seven }], changed: ['rateLimits'] })
  const row = () => files['/home/u/.claude/profile-status.txt']!.replace(/\x1b\[\d+m/g, '')
  await measure(23.4, 40)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  plan['t-work'] = { five_hour: { utilization: 5 }, seven_day: { utilization: 12 } }
  await run($, 'work')
  expect(row()).toBe('● work w@x │ 5h ▰▱▱▱▱▱▱▱▱▱ 5% │ 7d ▰▱▱▱▱▱▱▱▱▱ 12%\n') // read on the switch
  await measure(24, 41) // the engine still reading main's windows: not work's
  expect(await run($, 'list')).toContain('○ main  me@x · 5h 23% 7d 40%\n● work  w@x · 5h 5% 7d 12% · active')
  plan['t-work'] = { five_hour: { utilization: 9 }, seven_day: { utilization: 13 } }
  await clock.advance(61_000)
  await measure(25, 41) // a minute on, the next turn reads work's again
  expect(row()).toBe('● work w@x │ 5h ▰▱▱▱▱▱▱▱▱▱ 9% │ 7d ▰▱▱▱▱▱▱▱▱▱ 13%\n')
  const usage = await $.command.run({ command: 'usage', args: '', origin: { kind: 'plugin', name: 'profile' }, presentation: { isFullscreen: false, columns: 80 } } as any)
  expect(usage.text).toContain('Plan usage · work (w@x)')
  expect(usage.text).toContain('5h  ▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱ 9%\n7d  ▰▰▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱ 13%')
})

test('a switched session reads its plan with its own token, whatever the engine resolves; /usage says why a read failed', async ($, on) => {
  const { signIn, clock, plan, files, session } = stage(on)
  session.isAuthorizeBroken = true
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  plan['t-work'] = { five_hour: { utilization: 5 } }
  await run($, 'work')
  expect(files['/home/u/.claude/profile-usage/work.json']).toBe('[{"kind":"five_hour","percentUsed":5}]')
  const usage = () => $.command.run({ command: 'usage', args: '', origin: { kind: 'plugin', name: 'profile' }, presentation: { isFullscreen: false, columns: 80 } } as any)
  expect((await usage()).text).not.toContain('Last read failed')
  session.usageStatus['t-work'] = 429
  await clock.advance(61_000)
  expect((await usage()).text).toContain('5h  ▰▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱▱ 5%\nLast read failed: HTTP 429, tried again in 5 minutes')
})

test('a request refused for a used-up plan goes again on another account: asked first, by itself during a /goal', async ($, on) => {
  const { env, signIn, clock, rateLimits, keychain, toasts, files, holdUsage, session, tokens } = stage(on, ['Switch to work'])
  const sent: (string | undefined)[] = []
  on('turn.step', async function* (_$: any, e: any) { // the API: main, the login the session started on, is used up
    sent.push(env.ANTHROPIC_AUTH_TOKEN)
    const isOut = !env.ANTHROPIC_AUTH_TOKEN?.startsWith('t-work')
    rateLimits.splice(0, 9, { kind: 'five_hour', percentUsed: isOut ? 100 : 3 })
    return { turnId: e.turnId, index: e.index, answer: isOut ? '' : 'ok', toolUses: [], stopReason: isOut ? null : 'end_turn', usage: null }
  })
  const step = async () => {
    const s = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })
    for (;;) {
      const r = await s.next()
      if (r.done) return r.value
    }
  }
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)

  const held = holdUsage('t-work')
  const agreed = step()
  await held.reached
  expect(files['/home/u/.claude/profile-statusline/sess-1.txt']).toContain('w@x') // the row names work before its usage arrives
  held.open()
  expect((await agreed).answer).toBe('ok') // asked, and agreed
  expect(sent).toEqual([undefined, 't-work'])
  expect(await run($, 'list')).toContain('○ main  me@x · 5h 100%')

  await run($, 'main')
  sent.length = 0
  expect((await step()).stopReason).toBeNull() // asked, and dismissed: the turn fails as before
  expect(sent).toEqual(['t-main'])
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-main')

  await $.command.run({ command: 'goal', args: 'all tests pass', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as any)
  expect((await step()).answer).toBe('ok') // a goal runs: no one to ask
  expect(toasts.at(-1)).toBe('main is out of usage · switched to work to keep the goal going')

  await run($, 'main')
  const work = JSON.parse(keychain['cc-swap-login|work']!)
  // Hours on main: nothing used work's saved copy, so its access token has expired.
  const idle = (refreshToken: string) => JSON.stringify({ ...work, creds: JSON.stringify({ claudeAiOauth: { accessToken: 't-work', refreshToken, expiresAt: clock.now() - 3_600_000 } }) })
  keychain['cc-swap-login|work'] = idle('r-spent') // a refresh token the endpoint refuses
  expect((await step()).stopReason).toBeNull() // no use switching to it
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-main')
  expect(toasts.at(-1)).toContain("work: couldn't renew the saved login")
  keychain['cc-swap-login|work'] = idle('r-work')
  session.renewals['r-work'] = 't-work-3'
  expect((await step()).answer).toBe('ok') // renewed, then switched to
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work-3')
  expect(tokens().work).toBe('t-work-3') // its saved copy too: no copy keeps the spent refresh token
  expect(toasts.at(-1)).toBe('main is out of usage · switched to work to keep the goal going')
})

test('API credit comes after every account: pasted in a box, offered when asked, by itself during a /goal, back once a plan resets', async ($, on) => {
  const { env, signIn, clock, rateLimits, panes, files, plan, toasts } = stage(on, ['Use API credit', 'Switch to work', 'Use API credit'])
  const KEY = 'sk-ant-api03-test-0123456789abcdefghijWXYZ'
  const sent: string[] = []
  on('tool.call', { tool: 'Bash' }, () => { // `env`, as Bash would print it
    const out = `ANTHROPIC_API_KEY=${env.ANTHROPIC_API_KEY}\nHOME=/home/u\n`
    return { result: { stdout: out, stderr: '', interrupted: false }, text: out, ref: 1 }
  })
  on('turn.step', async function* (_$: any, e: any) { // every plan is used up for an hour; the Console key has credit
    const onKey = !env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_API_KEY === KEY
    sent.push(onKey ? 'key' : env.ANTHROPIC_AUTH_TOKEN ?? 'main')
    const resetsAt = new Date(clock.now() + 3_600_000).toISOString()
    rateLimits.splice(0, 9, ...(onKey ? [] : [{ kind: 'five_hour', percentUsed: 100, resetsAt }]))
    plan['t-main'] = plan['t-work'] = { five_hour: { utilization: 100, resets_at: resetsAt } } // what the usage endpoint says of either
    return { turnId: e.turnId, index: e.index, answer: onKey ? 'ok' : '', toolUses: [], stopReason: onKey ? 'end_turn' : null, usage: null }
  })
  const step = async () => {
    const s = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })
    for (;;) {
      const r = await s.next()
      if (r.done) return r.value
    }
  }
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)

  expect(await run($, 'add api')).toContain('Paste your Console API key')
  expect(panes.has('profile-api-key')).toBe(true)
  await $.ui.mount({ plugin: 'profile', surface: 'terminal', component: 'Pane', requestId: 'profile-api-key',
    props: { title: 'Console API key', isFocused: true, bodyColumns: 80, placement: 'inline', scroll: { offset: 0, bodyRows: 2 }, view: {} } } as any)
  await $.ui.input({ plugin: 'profile', key: 'api-key', text: 'hello' })
  expect(toasts.at(-1)).toContain('No Console API key')
  await $.ui.input({ plugin: 'profile', key: 'api-key', text: 'sk-ant-oat01-test-0123456789abcdefghij' }) // a login's token is no API key
  expect(toasts.at(-1)).toContain("can't pay for requests")
  await $.ui.input({ plugin: 'profile', key: 'api-key', text: 'sk-ant-usr-test-0123456789abcdefghijUSER' }) // a personal Console key
  expect(toasts.at(-1)).toContain('✓ api saved: Console API key …USER')
  await run($, 'add api') // the box again, for another key over that one
  await $.ui.input({ plugin: 'profile', key: 'api-key', text: ` ANTHROPIC_API_KEY="${KEY}"\n` }) // the key out of a copied line
  expect(toasts.at(-1)).toBe('✓ api saved: Console API key …WXYZ · billed only once every account is out of usage')
  expect(panes.has('profile-api-key')).toBe(false)
  expect(await run($, 'list')).toContain('○ work  w@x\n○ api   API credit · key …WXYZ')

  expect((await step()).answer).toBe('ok') // work had usage, API credit was chosen over it: it stays
  expect(sent).toEqual(['main', 'key'])
  await clock.advance(61_000)
  expect(env.ANTHROPIC_API_KEY).toBe(KEY)
  // Bash inherits the key: `env` must not carry it into the transcript.
  const printed = (await $.tool.call({ tool: 'Bash', command: 'env', description: 'Print the environment' } as any)) as any
  expect(JSON.stringify(printed)).not.toContain(KEY)
  expect(printed.result.stdout).toBe('ANTHROPIC_API_KEY=[redacted]\nHOME=/home/u\n')
  await run($, 'main')
  sent.length = 0

  expect((await step()).answer).toBe('ok') // main, then work, then the key: asked each time
  expect(sent).toEqual(['main', 't-work', 'key'])
  expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined() // it would outrank the key
  expect(JSON.parse(files['/home/u/.claude.json']!).customApiKeyResponses.approved).toEqual([KEY.slice(-20)])
  expect(await run($, 'list')).toContain('● api   API credit · key …WXYZ · active')
  expect(await run($, 'remove api')).toContain('api is the account this session uses')

  await clock.advance(3_660_000) // the plans reset
  expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  expect(toasts.at(-1)).toBe('main has usage again · back from API credit')

  sent.length = 0
  await $.command.run({ command: 'goal', args: 'ship it', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as any)
  expect((await step()).answer).toBe('ok') // a goal runs: no one to ask
  expect(sent).toEqual(['t-main', 't-work', 'key']) // main as a token: the session has sent work's
  expect(toasts.at(-1)).toBe('Every account is out of usage · on API credit to keep the goal going')

  expect(await run($, 'work')).toContain('✓ Switched to work (w@x)') // back by hand
  expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
})

test('an account past its windows with extra usage left is not out; once that is used up, it fails over', async ($, on) => {
  const answers = ['Switch to work']
  const { env, signIn, clock, rateLimits, plan } = stage(on, answers)
  on('turn.step', async function* (_$: any, e: any) { // main's requests fail; the engine reads its window at 100%
    const isWork = env.ANTHROPIC_AUTH_TOKEN === 't-work'
    rateLimits.splice(0, 9, { kind: 'five_hour', percentUsed: isWork ? 3 : 100 })
    return { turnId: e.turnId, index: e.index, answer: isWork ? 'ok' : '', toolUses: [], stopReason: isWork ? 'end_turn' : null, usage: null }
  })
  const step = async () => {
    const s = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 1 })
    for (;;) {
      const r = await s.next()
      if (r.done) return r.value
    }
  }
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  const extra = { is_enabled: true, monthly_limit: 5000, used_credits: 1200, utilization: 24, currency: 'USD' }
  plan['t-main'] = { five_hour: { utilization: 100 }, extra_usage: extra } as any // what the usage endpoint says of main

  expect((await step()).stopReason).toBeNull() // extra usage pays for main: it failed for another reason
  expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  expect(answers).toEqual(['Switch to work']) // nobody asked

  extra.used_credits = 5000 // the monthly limit reached
  expect((await step()).answer).toBe('ok')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
})

test('steps failing together switch once: the rest wait in short sleeps, then all go again on the new account', async ($, on) => {
  const answers = ['Switch to work']
  const { env, signIn, clock, rateLimits, argvs } = stage(on, answers)
  const sent: (string | undefined)[] = []
  on('turn.step', async function* (_$: any, e: any) { // main is used up
    sent.push(env.ANTHROPIC_AUTH_TOKEN)
    const isOut = env.ANTHROPIC_AUTH_TOKEN !== 't-work'
    rateLimits.splice(0, 9, { kind: 'five_hour', percentUsed: isOut ? 100 : 3 })
    return { turnId: e.turnId, index: e.index, answer: isOut ? '' : 'ok', toolUses: [], stopReason: isOut ? null : 'end_turn', usage: null }
  })
  const step = async (turnId: string) => {
    const s = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', messageCount: 1 })
    for (;;) {
      const r = await s.next()
      if (r.done) return r.value
    }
  }
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)

  const [a, b] = await Promise.all([step('a1'), step('a2')]) // two subagents
  expect([a.answer, b.answer]).toEqual(['ok', 'ok'])
  expect(sent).toEqual([undefined, undefined, 't-work', 't-work'])
  expect(answers).toEqual([]) // asked once: a second question would have been dismissed
  expect(argvs).toContain('sleep 2') // the waiting step's budget stops while a $ call is in flight
})

test('the cache hit rate counts every turn of parallel subagents ending together', async ($, on) => {
  const { files } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  const complete = (input: number, read: number) => $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1',
    usage: { input_tokens: input, output_tokens: 10, cache_read_input_tokens: read, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as any)
  await Promise.all([complete(1000, 0), complete(0, 3000)])
  await $.session.measure({ context: {} as any, rateLimits: [], changed: [] })
  expect(files['/home/u/.claude/profile-statusline/sess-1.txt']).toContain('Cache: 75%')
})

test('the status line is set once, and only where none was', async ($, on) => {
  const { files } = stage(on)
  const path = '/home/u/.claude/settings.json'
  files[path] = '{"enabledPlugins": {"profile@x": true}}'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(JSON.parse(files[path]!)).toEqual({
    enabledPlugins: { 'profile@x': true },
    statusLine: { type: 'command', command: 'sh ~/.claude/profile-statusline.sh', refreshInterval: 1 },
  })
  files[path] = '{}' // the user took it out
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(files[path]).toBe('{}')
  // set by a version that re-ran it every 10s: once a second now; an interval of the user's own stays
  files[path] = '{"statusLine": {"type": "command", "command": "sh ~/.claude/profile-statusline.sh", "refreshInterval": 10}}'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(JSON.parse(files[path]!).statusLine.refreshInterval).toBe(1)
  files[path] = '{"statusLine": {"type": "command", "command": "sh ~/.claude/profile-statusline.sh", "refreshInterval": 5}}'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(JSON.parse(files[path]!).statusLine.refreshInterval).toBe(5)
})

test('a desktop app session: shown as the app\'s account, and never switched, since Claude Code there sends only that', async ($, on) => {
  const { env, signIn, clock, files, keychain } = stage(on)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  keychain['cc-swap-login|api'] = JSON.stringify({ apiKey: 'sk-ant-api03-test-0123456789abcdefghijWXYZ' })
  Object.assign(env, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_USER_EMAIL: 'w@x' })
  env.CLAUDE_PROFILE_USING = 'main' // switched by an earlier version, to no effect
  env.ANTHROPIC_AUTH_TOKEN = 't-main'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(await run($, 'list')).toContain('● work') // the app's account, not the live login (main)
  expect(env.CLAUDE_PROFILE_USING).toBeUndefined()
  expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()

  const config = files['/home/u/.claude.json']
  expect(await run($, 'main')).toContain('always uses the app\'s own account')
  expect(await run($, 'api')).toContain('always uses the app\'s own account')
  expect(files['/home/u/.claude.json']).toBe(config) // nothing switched, no key approved
  expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  expect(await run($, '')).toContain('Accounts') // no picker of accounts it can't switch to
})

test('a status line of the user\'s own is kept', async ($, on) => {
  const { files } = stage(on)
  const path = '/home/u/.claude/settings.json'
  files[path] = '{"statusLine": {"type": "command", "command": "ccstatusline"}}'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  expect(files[path]).toBe('{"statusLine": {"type": "command", "command": "ccstatusline"}}')
})

test('a status line the project sets in place of the plugin\'s brings the row back above the prompt', async ($, on) => {
  const { files } = stage(on)
  on('session.root', () => ({ value: '/p' }))
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Text', props: {}, children: ['engine'] }))
  files['/home/u/.claude/settings.json'] = '{"statusLine": {"type": "command", "command": "sh ~/.claude/profile-statusline.sh"}}'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  const shown = async () => {
    await $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 5 }], changed: ['rateLimits'] })
    const ui = await $.ui.mount({
      plugin: 'profile', surface: 'terminal', component: 'AbovePrompt',
      props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
    })
    return (await ui.find({ type: 'Text' }))?.text !== 'engine'
  }
  expect(await shown()).toBe(false) // the plugin's status line prints it
  files['/p/.claude/settings.json'] = '{"statusLine": {"type": "command", "command": "my-line"}}'
  expect(await shown()).toBe(true)
  files['/p/.claude/settings.local.json'] = '{"statusLine": {"type": "command", "command": "cat ~/.claude/profile-status.txt"}}'
  expect(await shown()).toBe(false) // local settings over the project's
  files['/p/.claude/settings.local.json'] = '{"statusLine": {"type": "command", "command": "my-line"}}'
  delete files['/p/.claude/settings.json']
  expect(await shown()).toBe(true)
})

test('a narrow terminal drops the email, the countdowns, the cache, then the 7d bar, so the row never wraps', async ($, on) => {
  const { clock } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 98_500, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as any)
  const at = (min: number) => new Date(clock.now() + min * 60_000).toISOString()
  await $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 100, resetsAt: at(125) }, { kind: 'seven_day', percentUsed: 100, resetsAt: at(4560) }], changed: ['rateLimits'] } as any)
  // In full: ● main me@x │ 5h ▰▰▰▰▰▰▰▰▰▰ 100% ↻ 2h 5m │ 7d ▰▰▰▰▰▰▰▰▰▰ 100% ↻ 3d 4h │ Cache 99%, 81 cells.
  const row = async (bodyColumns: number) => {
    const ui = await $.ui.mount({
      plugin: 'profile', surface: 'terminal', component: 'AbovePrompt',
      props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns, scroll: { offset: 0, bodyRows: 10 }, view: {} },
    })
    const has = async (text: string) => !!(await ui.find({ type: 'Text', text }))
    return [await has('me@x'), await has('↻ 2h 5m'), await has('↻ 3d 4h'), await has('Cache'), await has('7d'), await has('5h'), await has('main')]
  }
  expect(await row(81)).toEqual([true, true, true, true, true, true, true])
  expect(await row(80)).toEqual([false, true, true, true, true, true, true])
  expect(await row(75)).toEqual([false, false, false, true, true, true, true])
  expect(await row(59)).toEqual([false, false, false, false, true, true, true])
  expect(await row(47)).toEqual([false, false, false, false, false, true, true])
})

test('a weekly bar shows only on an account with a weekly limit; a window past its reset reads 0%', async ($, on) => {
  const { files, clock } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  const row = () => files['/home/u/.claude/profile-status.txt']!.replace(/\x1b\[\d+m/g, '')
  await $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 5 }, { kind: 'seven_day', percentUsed: 40 }], changed: ['rateLimits'] })
  expect(row()).toBe('● main me@x │ 5h ▰▱▱▱▱▱▱▱▱▱ 5% │ 7d ▰▰▰▰▱▱▱▱▱▱ 40%\n')
  await $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 6 }], changed: ['rateLimits'] })
  expect(row()).toBe('● main me@x │ 5h ▰▱▱▱▱▱▱▱▱▱ 6%\n')
  const resetsAt = new Date(clock.now() + 10 * 60_000).toISOString()
  await $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 100, resetsAt }], changed: ['rateLimits'] } as any)
  await clock.advance(11 * 60_000) // reset since, no response yet
  expect(row()).toBe('● main me@x │ 5h ▱▱▱▱▱▱▱▱▱▱ 0%\n')
})

test("another window's reading of the account shows here within seconds, with no response of this window's", async ($, on) => {
  const { files, clock } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 5 }], changed: ['rateLimits'] })
  expect(files['/home/u/.claude/profile-usage/main.json']).toBe('[{"kind":"five_hour","percentUsed":5}]') // where every window reads it
  files['/home/u/.claude/profile-usage/main.json'] = '[{"kind":"five_hour","percentUsed":40}]' // another window's response
  await clock.advance(5000)
  expect(files['/home/u/.claude/profile-statusline/sess-1.live.txt']!.replace(/\x1b\[\d+m/g, '')).toContain('● main me@x │ 5h ▰▰▰▰▱▱▱▱▱▱ 40%\n')
  files['/home/u/.claude/profile-usage/main.json'] = '[{"kind":"five_' // caught mid-write: the last row stands
  await clock.advance(5000)
  expect(files['/home/u/.claude/profile-statusline/sess-1.live.txt']!.replace(/\x1b\[\d+m/g, '')).toContain('40%')
})

test('updating from before 0.4.6 keeps the bar: the reading it stored shows, and a reload keeps the engine\'s', async ($, on) => {
  const { files, store, rateLimits } = stage(on)
  store['limits:main'] = [{ kind: 'five_hour', percentUsed: 30 }] // what 0.4.5 kept
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  const row = () => files['/home/u/.claude/profile-status.txt']!.replace(/\x1b\[\d+m/g, '')
  expect(row()).toBe('● main me@x │ 5h ▰▰▰▱▱▱▱▱▱▱ 30%\n')
  rateLimits.push({ kind: 'five_hour', percentUsed: 33 }) // the engine's so far, which no measure repeats till it moves a point
  await $.session.start({ source: 'startup', cwd: '/p' } as any) // a reload
  expect(row()).toBe('● main me@x │ 5h ▰▰▰▱▱▱▱▱▱▱ 33%\n')
  expect(files['/home/u/.claude/profile-usage/main.json']).toBe('[{"kind":"five_hour","percentUsed":33}]')
})

test('the band above the prompt shows the account and its usage', async ($, on) => {
  const { clock, files, context } = stage(on)
  on('ui.render', { component: 'AbovePrompt' }, () => ({ type: 'Text', props: {}, children: ['engine'] })) // Claude Code's own band
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensAfter: 12_000 })) // Claude Code's own compaction
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  const resetsAt = new Date(clock.now() + 125 * 60_000).toISOString()
  const measure = () => $.session.measure({ context: {} as any, rateLimits: [{ kind: 'five_hour', percentUsed: 62.4, resetsAt }], changed: ['rateLimits'] } as any)
  await measure()
  const band = () => $.ui.mount({
    plugin: 'profile', surface: 'terminal', component: 'AbovePrompt',
    props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
  })
  // The same row, coloured, for a status line to print.
  const plain = (path: string) => files[path]!.replace(/\x1b\[\d+m/g, '')
  expect(plain('/home/u/.claude/profile-status.txt')).toBe('● main me@x │ 5h ▰▰▰▰▰▰▱▱▱▱ 62% ↻ 2h 5m\n')
  // And this session's whole status line, ccstatusline's line above it, for profile-statusline.sh.
  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't1', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 98_500, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as any)
  await measure()
  expect(plain('/home/u/.claude/profile-statusline/sess-1.txt')).toBe(
    'Model: Opus 5.5@EFFORT@ | Ctx: 216.3k | Cache: 99% | Context: ▰▰▱▱▱▱▱▱▱▱ 216.3k/1.0M (22%)\n● main me@x │ 5h ▰▰▰▰▰▰▱▱▱▱ 62% ↻ 2h 5m\n')
  // the script since 0.4.4 counts down to it; the .txt above is for one from before, which another window may have written
  expect(plain('/home/u/.claude/profile-statusline/sess-1.live.txt')).toContain('62% ↻ @R7500@\n')
  expect(files['/home/u/.claude/profile-statusline.sh']).toContain('profile-statusline/$id')
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'profile', surface, component: 'AbovePrompt',
      props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
    })
    expect(await ui.find({ text: 'main' })).toBeDefined()
    expect(await ui.find({ text: 'me@x' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: '62%' }))?.props.color).toBe('warning')
    expect(await ui.find({ text: '↻ 2h 5m' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: '99%' }))?.props.color).toBe('success') // the prompt cache's hit rate
    await ui.unmount()
  }
  // Once the status line prints the file, the row above the prompt steps aside.
  files['/home/u/.config/ccstatusline/settings.json'] = '{"commandPath": "cat ~/.claude/profile-status.txt"}'
  await measure()
  expect(await (await band()).find({ type: 'Text', text: 'main' })).toBeDefined() // ccstatusline isn't the status line
  files['/home/u/.claude/settings.json'] = '{"statusLine": {"type": "command", "command": "ccstatusline"}}'
  await measure()
  expect((await (await band()).find({ type: 'Text' }))?.text).toBe('engine')
  const desktop = await $.ui.mount({
    plugin: 'profile', surface: 'desktop', component: 'AbovePrompt',
    props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
  })
  expect(await desktop.find({ type: 'Text', text: 'main' })).toBeDefined() // no status line there
  // /compact is no turn, so no measure follows: the line shows the smaller context at once.
  delete context.tokens // the engine measures the context again only from the next response
  delete context.percent
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'hi', toolUses: [] }] } as any)
  expect(plain('/home/u/.claude/profile-statusline/sess-1.txt')).toContain('Ctx: 12.0k | Cache: 99% | Context: ▱▱▱▱▱▱▱▱▱▱ 12.0k/1.0M (1%)')
  await clock.advance(60_000) // the minute's redraw keeps it
  expect(plain('/home/u/.claude/profile-statusline/sess-1.txt')).toContain('Ctx: 12.0k')
})

test('Remote Control on at startup stays connected through an add and a switch: the shared login, its own, never moves', async ($, on) => {
  const { files, remote, signIn, clock } = stage(on)
  files['/home/u/.claude/settings.json'] = '{"remoteControlAtStartup":true}'
  await start($)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(5500)
  await run($, 'work')
  await clock.advance(5500)
  expect(remote.length).toBe(0)
})

test('reconnects Remote Control for a phone attached, not for the desktop app', async ($, on) => {
  const { remote, signIn, clock, surfaces } = stage(on)
  await start($)
  surfaces.splice(0, 1, 'desktop')
  signIn('t-work', 'w@x') // another window's /login
  await clock.advance(5500)
  expect(remote.length).toBe(0)
  surfaces.push('mobile')
  signIn('t-main', 'me@x')
  await clock.advance(5500)
  expect(remote.length).toBe(1)
})

test('in the desktop app, reconnects only a session that turned Remote Control on', async ($, on) => {
  const { files, remote, signIn, clock, surfaces } = stage(on)
  files['/home/u/.claude/settings.json'] = '{"remoteControlAtStartup":true}' // the terminal's auto-connect
  surfaces.splice(0, 1, 'desktop')
  await start($)
  signIn('t-work', 'w@x') // another window's /login
  await clock.advance(5500)
  expect(remote.length).toBe(0)
  await $.command.run({ command: 'remote-control', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as any)
  expect(remote.length).toBe(1) // the person turned it on
  signIn('t-main', 'me@x')
  await clock.advance(5500)
  expect(remote.length).toBe(2)
})

test('reconnects Remote Control when another window switches the login', async ($, on) => {
  const { files, remote, signIn, clock } = stage(on)
  files['/home/u/.claude/settings.json'] = '{"remoteControlAtStartup":true}'
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await clock.advance(5000)
  expect(remote.length).toBe(0) // nothing changed
  signIn('t-work', 'w@x') // e.g. /profile work in another window
  await clock.advance(5500)
  expect(remote.length).toBe(1)
  await clock.advance(5000)
  expect(remote.length).toBe(1) // once per change
})

test('a switched session follows token refreshes, so its copy is never the revoked one', async ($, on) => {
  const { keychain, env, signIn, clock } = stage(on)
  await $.session.start({ source: 'startup', cwd: '/p' } as any)
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3500)
  await run($, 'work')
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
  const work = JSON.parse(keychain['cc-swap-login|work']!)
  keychain['cc-swap-login|work'] = JSON.stringify({ ...work, creds: creds('t-work-2') }) // another window on work renewed it
  await clock.advance(60_000)
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-work-2')
  await run($, 'main') // back on the shared login's account: its token
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('t-main')
})

test("a saved copy nothing used for hours is renewed on a switch, never handed over dead; one that can't be is refused", async ($, on) => {
  const s = stage(on)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  const work = JSON.parse(s.keychain['cc-swap-login|work']!)
  const idle = (refreshToken: string) => JSON.stringify({ ...work, creds: JSON.stringify({ claudeAiOauth: {
    accessToken: 't-work', refreshToken, expiresAt: s.clock.now() - 8 * 3_600_000, scopes: ['user:inference'] } }) })
  s.keychain['cc-swap-login|work'] = idle('r-spent')
  const was = JSON.stringify(s.keychain)
  expect(await run($, 'work')).toBe("! work's saved login has expired and couldn't be renewed · /profile remove work, then /profile add work")
  expect(JSON.stringify(s.keychain)).toBe(was) // nothing changed
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()

  s.keychain['cc-swap-login|work'] = idle('r-work')
  s.session.renewals['r-work'] = 't-work-2'
  expect(await run($, 'work')).toContain('✓ Switched to work (w@x)')
  expect([s.env.ANTHROPIC_AUTH_TOKEN, s.liveToken(), s.tokens().work]).toEqual(['t-work-2', 't-main', 't-work-2'])
  const saved = JSON.parse(JSON.parse(s.keychain['cc-swap-login|work']!).creds).claudeAiOauth
  expect(saved).toEqual({ accessToken: 't-work-2', refreshToken: 'r-t-work-2', expiresAt: s.clock.now() + 28_800_000, scopes: ['user:inference'] })
})

test('a switched session renews the token it holds once it expires, and reads its plan usage every minute, idle or mid-turn', async ($, on) => {
  const s = stage(on)
  await start($)
  const t0 = s.clock.now() // the minute's timer counts from here
  await added($, s, 'work', 't-work', 'w@x')
  await run($, 'work')
  s.signIn('t-work', 'w@x') // another window's /login made work the shared login
  // Work's token runs out in 90s, and no window sends it to renew it ahead.
  s.keychain[LIVE] =JSON.stringify({ claudeAiOauth: { accessToken: 't-work', refreshToken: 'r-t-work', expiresAt: t0 + 90_000 }, mcpOAuth: { linear: 'm1' } })
  s.session.renewals['r-t-work'] = 't-work-2'
  s.plan['t-work-2'] = { five_hour: { utilization: 42 } }
  await s.clock.set(t0 + 60_000) // due, not expired: windows sending the live login renew it first
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
  await s.clock.set(t0 + 120_000) // expired, and none did
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-work-2')
  expect(JSON.parse(s.keychain[LIVE]!)).toMatchObject({ claudeAiOauth: { accessToken: 't-work-2' }, mcpOAuth: { linear: 'm1' } }) // MCP sign-ins stay
  expect(s.tokens().work).toBe('t-work-2') // the saved copy held the same token: renewed too
  // No response since the switch: the minute's timer read the plan, with the renewed token.
  expect(s.files['/home/u/.claude/profile-status.txt']!.replace(/\x1b\[\d+m/g, '')).toBe('● work w@x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42%\n')
})

test("a renewal waits on Claude Code's refresh lock, and takes what its holder renewed instead of spending the refresh token again", async ($, on) => {
  const s = stage(on)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  const work = JSON.parse(s.keychain['cc-swap-login|work']!)
  const saved = (tok: string, expiresAt: number) => JSON.stringify({ ...work, creds: JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: `r-${tok}`, expiresAt } }) })
  s.keychain['cc-swap-login|work'] = saved('t-work', s.clock.now() - 3_600_000) // expired
  s.session.renewals['r-t-work'] = 't-work-2'
  s.session.isLockHeld = true // another window renews work right now
  const switching = run($, 'work')
  await s.clock.advance(1000)
  s.keychain['cc-swap-login|work'] = saved('t-work-9', s.clock.now() + 28_800_000) // what it renewed
  s.session.isLockHeld = false
  await s.clock.advance(1000)
  expect(await switching).toContain('✓ Switched to work (w@x)')
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-work-9')
  expect(s.session.renewals['r-t-work']).toBe('t-work-2') // never sent: the server would have revoked the pair
  expect(s.argvs).toContain('rmdir /home/u/.claude/.oauth_refresh.lock') // released
})

test("the shared login's account keeps its saved copy current, so a /login over it leaves that account working", async ($, on) => {
  const s = stage(on)
  await start($)
  await added($, s, 'work', 't-work', 'w@x') // main saved as it was then
  s.keychain[LIVE] = creds('t-main-2') // Claude Code renewed main, spending the saved copy's refresh key
  await s.clock.advance(60_000)
  expect(s.tokens().main).toBe('t-main-2')
  expect(s.argvs).toContain('rmdir /home/u/.claude/.oauth_refresh.lock') // copied under the refresh lock
})

test('bare /profile picks from a dialog, falls back to the list', async ($, on) => {
  const { signIn, clock } = stage(on, ['work (w@x)'])
  expect(await run($, '')).toContain('● main  me@x · active')
  await run($, 'add work')
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  expect(await run($, '')).toContain('✓ Switched to work (w@x)')
  expect(await run($, '')).toContain('● work  w@x · active') // dismissed: the list
})

test('autocompletes accounts and verbs', async ($, on) => {
  stage(on)
  on('prompt.autocomplete', () => ({ suggestions: [] }))
  await run($, 'add work')
  const ac = (text: string, token: string) =>
    $.prompt.autocomplete({ text, cursor: text.length, token, start: text.length - token.length }).then(r => r.suggestions.map(s => s.text))
  expect(await ac('/profile w', 'w')).toEqual(['work'])
  expect(await ac('/profile r', 'r')).toEqual(['remove'])
})

test('on Linux the logins are files: ~/.claude/.credentials.json and ~/.claude/profile-logins', async ($, on) => {
  const files: Record<string, string> = {
    '/home/u/.claude.json': JSON.stringify({ oauthAccount: { emailAddress: 'me@x' } }),
    '/home/u/.claude/.credentials.json': creds('t-main'),
  }
  const argvs: string[] = []
  let isDiskFull = false
  const env: Record<string, string | undefined> = { HOME: '/home/u' }
  on('env.get', (_$: any, e: any) => ({ value: env[e.name] }))
  on('env.set', (_$: any, e: any) => ((env[e.name] = e.value), { value: undefined }))
  mock.store(on)
  const clock = mock.clock(on)
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('fs.read', (_$: any, e: any) => (e.path in files ? { value: files[e.path] } : { deny: 'ENOENT' }))
  on('fs.write', (_$: any, e: any) => ((files[e.path] = e.text), { value: undefined }))
  on('fs.list', (_$: any, e: any) => ({
    value: Object.keys(files).filter(f => f.startsWith(`${e.path}/`)).map(f => ({ name: f.slice(e.path.length + 1), kind: 'file', size: 1, mtimeMs: 0, isLink: false })),
  }))
  on('process.run', (_$: any, e: any) => {
    argvs.push(e.argv.join(' '))
    if (e.argv[0] === 'rm') for (const f of Object.keys(files)) if (f === e.argv[2] || f.startsWith(`${e.argv[2]}/`)) delete files[f]
    if (e.argv[0] === 'sh' && e.argv[2].includes('mv -f')) {
      if (isDiskFull) return { value: { exitCode: 1, stdout: '', stderr: 'No space left on device', isStdoutTruncated: false, isStderrTruncated: false } }
      files[e.argv[4]] = e.init.stdin // the file moved into place
    }
    return { value: { exitCode: 0, stdout: e.argv[0] === 'uname' ? 'Linux\n' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  // What `claude auth login` writes, in the add's own folder.
  const signIn = (tok: string, email: string) => {
    files['/home/u/.claude/profile-add/.credentials.json'] = creds(tok)
    files['/home/u/.claude/profile-add/.claude.json'] = JSON.stringify({ oauthAccount: { emailAddress: email } })
  }
  await run($, 'add work')
  expect(argvs.some(a => a.includes('security'))).toBe(false)
  signIn('t-work', 'w@x')
  await clock.advance(3000)
  expect(files['/home/u/.claude/profile-logins/work.json']).toContain('t-work')
  expect(files['/home/u/.claude/.credentials.json']).toBe(creds('t-main')) // the shared login never moved
  expect(files['/home/u/.claude/profile-add/.credentials.json']).toBeUndefined() // the sign-in's copy cleared
  expect(argvs.some(a => a.includes('umask 077'))).toBe(true)

  expect(await run($, 'work')).toContain('✓ Switched to work (w@x)')
  expect(files['/home/u/.claude/.credentials.json']).toBe(creds('t-main')) // the shared login stays
  expect(await run($, 'list')).toContain('● work  w@x · active')
  await run($, 'main')
  expect(await run($, 'add home')).toContain('✓ Sign-in for home opened')
  isDiskFull = true // the write goes to a file moved into place: no half-written login is left
  signIn('t-home', 'h@x')
  await clock.advance(3000)
  expect(files['/home/u/.claude/profile-logins/home.json']).toBeUndefined()
  isDiskFull = false
  await clock.advance(3000) // tried again
  expect(files['/home/u/.claude/profile-logins/home.json']).toContain('t-home')
  expect(await run($, 'remove work')).toBe('✓ Removed work')
  expect(files['/home/u/.claude/profile-logins/work.json']).toBeUndefined()
})

// Failures the reliability audit reproduced: each test fails without its fix.

const CONSOLE_KEY = 'sk-ant-api03-test-0123456789abcdefghijWXYZ'
const LINE = (sid: string) => `/home/u/.claude/profile-statusline/${sid}.txt`
const start = ($: any) => $.session.start({ source: 'startup', cwd: '/p' } as any)
/** A new `claude`: nothing of the last process's environment. */
const newProcess = (s: ReturnType<typeof stage>) => ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_PROFILE_USING', 'CLAUDE_PROFILE_OPENED', 'CLAUDE_PROFILE_ON_TOKEN'].forEach(k => delete s.env[k])

/** `/profile add <name>`, and the browser sign-in as `email`. */
async function added($: any, s: ReturnType<typeof stage>, name: string, tok: string, email: string) {
  expect(await run($, `add ${name}`)).toContain('✓ Sign-in for')
  s.signIn(tok, email)
  await s.clock.advance(3000)
}

async function step($: any, turnId = 't1') {
  const it = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-5', messageCount: 1 })
  for (;;) {
    const r = await it.next()
    if (r.done) return r.value
  }
}

/** The API: main (the login the session started on) is used up; another account or the Console key answers. */
function api(on: any, s: ReturnType<typeof stage>, before?: (turnId: string) => Promise<void>) {
  const sent: string[] = []
  on('turn.step', async function* (_$: any, e: any) {
    if (before) await before(e.turnId)
    const who = !s.env.ANTHROPIC_AUTH_TOKEN && s.env.ANTHROPIC_API_KEY === CONSOLE_KEY ? 'key' : s.env.ANTHROPIC_AUTH_TOKEN ?? 'main'
    sent.push(who)
    const isOut = who === 'main' || who === 't-main' // on its login, or its token
    s.rateLimits.splice(0, 9, ...(isOut ? [{ kind: 'five_hour', percentUsed: 100 }] : []))
    return { turnId: e.turnId, index: e.index, answer: isOut ? '' : 'ok', toolUses: [], stopReason: isOut ? null : 'end_turn', usage: null }
  })
  return sent
}

test('a sign-in is saved only once it is whole, in its own folder: retried after a failed write, held till both its parts land, one account under two names refused', async ($, on) => {
  const s = stage(on)
  // The slot write fails once: tried again.
  expect(await run($, 'add work')).toContain('✓ Sign-in for work opened')
  s.session.isKeychainBroken = true
  s.signIn('t-work', 'w@x')
  await s.clock.advance(3000)
  s.session.isKeychainBroken = false
  await s.clock.advance(3000)
  expect(s.tokens().work).toBe('t-work')
  expect([s.liveToken(), s.liveEmail()]).toEqual(['t-main', 'me@x']) // the shared login never moved

  // The account lands before its credential, or the credential before its account: saved once both have.
  expect(await run($, 'add home')).toContain('✓ Sign-in for home opened')
  s.files[ADD_CONFIG] = JSON.stringify({ oauthAccount: { emailAddress: 'h@x' } })
  await s.clock.advance(3000)
  expect(s.tokens().home).toBeUndefined()
  s.keychain[`${ADD_KEY}|me`] = creds('t-home')
  await s.clock.advance(3000)
  expect(s.tokens().home).toBe('t-home')
  expect(await run($, 'add fourth')).toContain('✓ Sign-in for fourth opened')
  s.keychain[`${ADD_KEY}|me`] = creds('t-fourth')
  await s.clock.advance(6000)
  expect(s.tokens().fourth).toBeUndefined()
  s.files[ADD_CONFIG] = JSON.stringify({ oauthAccount: { emailAddress: 'f@x' } })
  await s.clock.advance(3000)
  expect(s.tokens().fourth).toBe('t-fourth')

  // The browser reused home's claude.ai sign-in: not saved a second time.
  expect(await run($, 'add other')).toContain('✓ Sign-in for other opened')
  s.signIn('t-home-b', 'h@x')
  await s.clock.advance(3000)
  expect(s.tokens().other).toBeUndefined()
  expect(s.toasts.at(-1)).toContain("That sign-in is home's account")
  expect(s.tokens().home).toBe('t-home')

  // The browser came back as the account you're on: refused once the sign-in has finished.
  s.session.loginPid = '777'
  expect(await run($, 'add fifth')).toContain('✓ Sign-in for fifth opened')
  s.signIn('t-main-3', 'me@x')
  await s.clock.advance(3000)
  expect(s.toasts.at(-1)).not.toContain('fifth') // still running
  s.session.isLoginRunning = false
  await s.clock.advance(3000)
  expect(s.toasts.at(-1)).toContain("That sign-in is main's account, so fifth wasn't saved")
  expect([s.tokens().fifth, s.tokens().main, s.liveToken()]).toEqual([undefined, 't-main', 't-main'])
  expect(await run($, 'add fifth')).toContain('✓ Sign-in for fifth opened') // no 10-minute wait
})

test("a login is never saved under another account's name: a window still on 0.4 caught between its two writes", async ($, on) => {
  const s = stage(on)
  await added($, s, 'work', 't-work', 'w@x')
  s.keychain[LIVE] = creds('t-work') // its /profile work: the login written, the account not yet
  expect(await run($, 'add personal')).toContain('✓ Sign-in for personal opened') // saves the shared login as main's first
  expect(s.tokens().main).toBe('t-main') // not work's token
})

test("data that can't be read doesn't break the plugin: a failed uname, a name printed as hex, a cut-off account, a Keychain listing that fails at startup", async ($, on) => {
  const s = stage(on)
  s.session.isUnameBlocked = true // refused, never taken for Linux: no sign-in starts unwatched
  expect(await run($, 'add work')).toMatch(/^! /)
  expect(s.argvs.some(a => a.includes('claude auth login'))).toBe(false)
  s.session.isUnameBlocked = false

  s.session.isHexForNonAscii = true
  expect(await run($, 'add work')).toContain('✓ Sign-in for work opened')
  s.keychain[`${ADD_KEY}|me`] = creds('t-work')
  s.files[ADD_CONFIG] = JSON.stringify({ oauthAccount: { emailAddress: 'w@x', displayName: 'Zoë' } })
  await s.clock.advance(3000)
  expect(await run($, 'list')).toContain('○ work  w@x')

  s.keychain['cc-swap-login|bad'] = '{"creds":"{\\"claudeAiOauth' // cut off mid-write
  expect(await run($, 'list')).toContain('● main')
  expect(await run($, 'remove bad')).toBe('✓ Removed bad')

  s.signIn('t-work', 'w@x') // this window starts on work, and its first Keychain listing fails
  s.session.dumpFailures = 1
  await start($)
  expect(await run($, 'list')).toContain('● work  w@x · active')
})

test("remove: cancels a pending add from any window, says so when the delete fails, drops the name's old readings", async ($, on) => {
  const s = stage(on)
  await start($)
  s.files[MARK] = JSON.stringify({ name: 'work', prev: 'main', prevAccount: { emailAddress: 'me@x' }, until: s.clock.now() + 600_000, pid: '4242' })
  expect(await run($, 'remove work')).toBe('✓ Removed work') // another window's add
  expect(s.argvs).toContain('kill 4242') // its browser sign-in stops too
  s.files[MARK] = JSON.stringify({ name: 'home', prev: 'main', until: s.clock.now() + 600_000, pid: '4343' })
  s.session.isLoginRunning = false // exited: the pid may be another process's by now
  expect(await run($, 'remove home')).toBe('✓ Removed home')
  expect(s.argvs).not.toContain('kill 4343')

  await added($, s, 'work', 't-work', 'w@x')
  s.plan['t-work'] = { five_hour: { utilization: 100, resets_at: new Date(s.clock.now() + 4 * 3_600_000).toISOString() } }
  await run($, 'work')
  await run($, 'main')
  s.session.isDeleteBroken = true
  expect(await run($, 'remove work')).toMatch(/^! Couldn't remove work/)
  s.session.isDeleteBroken = false
  expect(await run($, 'remove work')).toBe('✓ Removed work')
  await added($, s, 'work', 't-work2', 'w2@x') // another account under the name
  expect(await run($, 'list')).not.toContain('w2@x · 5h')
})

test("plan readings land on the right account: one in flight during a switch keeps its own; a switched account the endpoint can't read goes by its last", async ($, on) => {
  const s = stage(on, ['Switch to main'])
  on('turn.step', async function* (_$: any, e: any) { // work is used up
    const isOut = s.env.ANTHROPIC_AUTH_TOKEN === 't-work'
    return { turnId: e.turnId, index: e.index, answer: isOut ? '' : 'ok', toolUses: [], stopReason: isOut ? null : 'end_turn', usage: null }
  })
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  s.plan['t-work'] = { five_hour: { utilization: 100, resets_at: new Date(s.clock.now() + 3_600_000).toISOString() } }
  s.plan['t-main'] = { five_hour: { utilization: 10 } }
  await run($, 'work')
  await s.clock.advance(61_000)
  const held = s.holdUsage('t-work')
  const measuring = $.session.measure({ context: {} as any, rateLimits: [], changed: ['context'] }) // reads work again
  await held.reached
  expect(await run($, 'main')).toContain('✓ Switched to main')
  held.open()
  await measuring
  expect(await run($, 'list')).toContain('● main  me@x · 5h 10%')

  expect(await run($, 'work')).toContain('✓ Switched to work')
  s.session.usageStatus['t-work'] = 429 // the endpoint takes a few reads a minute
  expect((await step($)).answer).toBe('ok')
  expect(s.asked).toEqual(['work is out of usage. Switch to main and continue?'])
})

test("goals and API credit: a goal the model sets runs unattended, an expired login that can't be renewed is named, clearing the goal stops the billing it took by itself", async ($, on) => {
  const s = stage(on) // nobody answers: a question is dismissed
  on('tool.call', { tool: 'ProposeGoal' }, (_$: any, e: any) => ( // Claude Code sets the goal as /goal does
    s.goalStatus({ met: false, sentinel: true, condition: e.condition }), { result: { condition: e.condition, askUser: false } }))
  const sent = api(on, s)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  const work = JSON.parse(s.keychain['cc-swap-login|work']!)
  // Expired hours ago, and its refresh token spent elsewhere: the endpoint refuses it.
  s.keychain['cc-swap-login|work'] = JSON.stringify({ ...work, creds: JSON.stringify({ claudeAiOauth: { accessToken: 't-work', refreshToken: 'r-spent', expiresAt: s.clock.now() - 3_600_000 } }) })
  s.keychain['cc-swap-login|api'] = JSON.stringify({ apiKey: CONSOLE_KEY })

  await $.tool.call({ tool: 'ProposeGoal', condition: 'all tests pass', ask_user: false } as any)
  expect((await step($)).answer).toBe('ok')
  expect(sent).toEqual(['main', 'key'])
  expect(s.asked).toEqual([])
  expect(s.toasts.at(-1)).toContain("work: couldn't renew the saved login")

  await command($, 'goal', 'clear')
  expect(s.env.ANTHROPIC_API_KEY).toBeUndefined()
  sent.length = 0
  expect((await step($)).answer).toBe('') // asked, and dismissed: not billed
  expect(sent).toEqual(['main'])
  expect(s.asked[0]).toContain("work's saved login couldn't be renewed")
})

test("a goal is read from the transcript as Claude Code reads it: one from before a resume runs unattended, one met by itself doesn't", async ($, on) => {
  const s = stage(on) // nobody answers: a question is dismissed
  const sent = api(on, s)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  s.goalStatus({ met: false, sentinel: true, condition: 'ship it' }) // set before this process started: no /goal ran here
  s.goalStatus({ met: false, condition: 'ship it', reason: 'not yet' }) // judged, and going on
  // Talk of goals, not goal entries: quoted in a message, and in a file Claude Code attached.
  s.session.transcript.push(JSON.stringify({ type: 'user', message: { content: '{"type":"attachment","attachment":{"type":"goal_status","met":true}}' } }))
  s.session.transcript.push(JSON.stringify({ type: 'attachment', attachment: { type: 'edited_text_file', snippet: "a?.type === 'goal_status'" } }))
  expect((await step($)).answer).toBe('ok')
  expect(sent).toEqual(['main', 't-work'])
  expect(s.asked).toEqual([])

  await run($, 'main')
  s.goalStatus({ met: true, condition: 'ship it', iterations: 2 }) // met by itself: no /goal clear
  sent.length = 0
  expect((await step($)).answer).toBe('') // asked, and dismissed
  expect(sent).toEqual(['t-main'])
  expect(s.asked).toEqual(['main is out of usage. Switch to work and continue?'])
})

test("a login refused outright fails over like a used-up plan, and isn't picked again; one another window renewed meanwhile goes again on the fresh token", async ($, on) => {
  const s = stage(on) // nobody answers: a question is dismissed
  const sent: string[] = []
  const dead = new Set<string>()
  on('turn.step', async function* (_$: any, e: any) { // the API: a dead token is refused; main runs out once its window says so
    const who = s.env.ANTHROPIC_AUTH_TOKEN ?? 'main'
    sent.push(who)
    const isOk = !dead.has(who) && !(who === 't-main' && s.rateLimits.length)
    return { turnId: e.turnId, index: e.index, answer: isOk ? 'ok' : '', toolUses: [], stopReason: isOk ? 'end_turn' : null, usage: null }
  })
  const kill = (tok: string) => (dead.add(tok), (s.session.usageStatus[tok] = 401))
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  await command($, 'goal', 'ship it')
  expect(await run($, 'work')).toContain('✓ Switched to work')

  // Another window renews work while this one's request is out: the copy it sent is revoked.
  kill('t-work')
  const held = s.holdUsage('t-work')
  const going = step($)
  await held.reached
  s.keychain['cc-swap-login|work'] = JSON.stringify({ ...JSON.parse(s.keychain['cc-swap-login|work']!), creds: creds('t-work-2') })
  held.open()
  expect((await going).answer).toBe('ok')
  expect(sent).toEqual(['t-work', 't-work-2'])

  kill('t-work-2') // revoked for good, say its refresh key spent elsewhere
  sent.length = 0
  expect((await step($)).answer).toBe('ok')
  expect(sent).toEqual(['t-work-2', 't-main'])
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-main')
  expect(s.toasts.at(-1)).toBe("work's login was refused · switched to main to keep the goal going · /profile remove work, then /profile add work")

  s.rateLimits.splice(0, 9, { kind: 'five_hour', percentUsed: 100 }) // main runs out: work's refused token isn't tried again
  s.plan['t-main'] = { five_hour: { utilization: 100 } }
  sent.length = 0
  expect((await step($)).stopReason).toBeNull()
  expect(sent).toEqual(['t-main'])
  expect(s.toasts.at(-1)).toBe("main is out of usage · work: couldn't renew the saved login, /profile remove and /profile add it again")
  expect(s.asked).toEqual([])

  await run($, 'work') // back on it by hand, with nowhere left to go: the way out starts with leaving it
  expect((await step($)).stopReason).toBeNull()
  expect(s.toasts.at(-1)).toBe("work's login was refused, and every other account is out of usage · /profile main, then /profile remove work, then /profile add work")
})

test("a token the session was started with isn't taken for a dead login when the usage endpoint refuses it", async ($, on) => {
  const s = stage(on)
  s.env.ANTHROPIC_AUTH_TOKEN = 't-gateway' // `ANTHROPIC_AUTH_TOKEN=… claude`, say a gateway's
  s.session.usageStatus['t-gateway'] = 401
  on('turn.step', async function* (_$: any, e: any) { // the gateway fails a request, for its own reasons
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
  })
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  await command($, 'goal', 'ship it')
  expect((await step($)).stopReason).toBeNull()
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-gateway') // never swapped for work's
})

test('steps running out together ask once, even when the answer is to stay', async ($, on) => {
  const s = stage(on, ['Stay on main', 'Stay on main'])
  let bIn!: () => void
  let bGo!: () => void
  const isIn = new Promise<void>(r => (bIn = r))
  const go = new Promise<void>(r => (bGo = r))
  api(on, s, async turnId => {
    if (turnId !== 'b') return
    bIn() // b's request is in flight on main
    await go
  })
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  const b = step($, 'b')
  await isIn
  expect((await step($, 'a')).stopReason).toBeNull() // asked: stay
  bGo() // b's refusal lands a moment later
  expect((await b).stopReason).toBeNull()
  expect(s.asked).toHaveLength(1)
})

test('a key a tool started with stays blanked when the session leaves API credit while it runs', async ($, on) => {
  const s = stage(on)
  let ran!: () => void
  let done!: () => void
  const isRan = new Promise<void>(r => (ran = r))
  const isDone = new Promise<void>(r => (done = r))
  on('tool.call', { tool: 'Bash' }, async () => {
    const inherited = s.env.ANTHROPIC_API_KEY // what the child process got
    ran()
    await isDone // `sleep 90; env`
    const out = `ANTHROPIC_API_KEY=${inherited}\n`
    return { result: { stdout: out, stderr: '', interrupted: false }, text: out, ref: 1 }
  })
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  s.keychain['cc-swap-login|api'] = JSON.stringify({ apiKey: CONSOLE_KEY })
  expect(await run($, 'api')).toContain('✓ Switched to api')
  const printed = $.tool.call({ tool: 'Bash', command: 'sleep 90; env', description: 'env' } as any)
  await isRan
  expect(await run($, 'main')).toContain('✓ Switched to main')
  done()
  expect(JSON.stringify(await printed)).not.toContain(CONSOLE_KEY)
})

test('a billing refusal on API credit goes back to an account with usage and says why', async ($, on) => {
  const s = stage(on)
  on('classic.StopFailure', () => ({ value: {} }))
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  s.keychain['cc-swap-login|api'] = JSON.stringify({ apiKey: CONSOLE_KEY })
  await $.classic.StopFailure({ error: 'billing_error' }) // on main: not the key's
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  expect(await run($, 'api')).toContain('✓ Switched to api')
  await $.classic.StopFailure({ error: 'rate_limit' }) // another kind: stays
  expect(s.env.ANTHROPIC_API_KEY).toBe(CONSOLE_KEY)
  await $.classic.StopFailure({ error: 'billing_error' })
  expect(s.env.ANTHROPIC_API_KEY).toBeUndefined()
  expect(s.toasts.at(-1)).toContain('Credit balance too low')
  expect(s.toasts.at(-1)).toMatch(/switched back to (main|work), send your message again$/)
})

test('a new claude opens on the account last picked with /profile; a reload stays put, and a removed pick opens on the shared login', async ($, on) => {
  const s = stage(on)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  await run($, 'work')
  newProcess(s)
  await start($)
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')
  expect(s.liveToken()).toBe('t-main') // the shared login stays main's
  expect(await run($, 'list')).toContain('● work  w@x · active')

  expect(await run($, 'main')).toContain('✓ Switched to main')
  s.store.picked = 'work' // another window picked work since
  await start($) // a reload: this window stays where it was put
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-main')

  expect(await run($, 'remove work')).toBe('✓ Removed work')
  newProcess(s)
  await start($)
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined() // no account left to switch to: the login as it is
  expect(s.toasts.filter(t => t.startsWith('New windows'))).toEqual([])
})

test("a new claude with another account saved opens on a token, the shared login's account's too, so no switch changes who Claude Code takes the conversation for; a resumed conversation an account began, and a credential of the session's own, stay as they are", async ($, on) => {
  const s = stage(on)
  /** Claude Code's record, in the transcript, of who began the conversation. */
  const beganBy = (accountUuid: string) => s.session.transcript.push(JSON.stringify({ type: 'session-owner', accountUuid, sessionId: s.session.id }))
  await start($)
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined() // one account, nothing to switch to: the login as it is
  await added($, s, 'work', 't-work', 'w@x')

  newProcess(s)
  await start($)
  expect([s.env.ANTHROPIC_AUTH_TOKEN, s.env.CLAUDE_PROFILE_USING]).toEqual(['t-main', 'main'])
  expect(s.liveToken()).toBe('t-main') // no login written
  expect(await run($, 'list')).toContain('● main  me@x · active')
  expect(await run($, 'main')).toBe('✓ Already on main')
  await run($, 'work')
  await run($, 'main')
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-main') // a token throughout

  // Resumed: Claude Code has it down as an account's own, and would stop to ask were it sent on a token.
  beganBy('0a4a8f04-main')
  s.store.picked = 'work'
  newProcess(s)
  await start($)
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  beganBy('ANTHROPIC_AUTH_TOKEN') // begun on a token: on one again, the pick's
  newProcess(s)
  await start($)
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-work')

  // `ANTHROPIC_AUTH_TOKEN=… claude`, say a gateway's: not the plugin's to move.
  s.session.transcript.length = 0
  delete s.store.picked
  newProcess(s)
  s.env.ANTHROPIC_AUTH_TOKEN = 't-gateway'
  await start($)
  expect([s.env.ANTHROPIC_AUTH_TOKEN, s.env.CLAUDE_PROFILE_USING]).toEqual(['t-gateway', undefined])
})

test('a token sync in flight never puts back a token a switch just replaced; a moment of unreadable ~/.claude.json is no login change', async ($, on) => {
  const s = stage(on)
  s.files['/home/u/.claude/settings.json'] = '{"remoteControlAtStartup":true}'
  await start($)
  const t0 = s.clock.now() // the minute's timer counts from here
  await added($, s, 'work', 't-work', 'w@x')
  await run($, 'work')
  const work = JSON.parse(s.keychain['cc-swap-login|work']!)
  s.keychain['cc-swap-login|work'] = JSON.stringify({ ...work, creds: creds('t-work-2') }) // another window on work renewed it
  s.session.dumpDelayMs = 1000 // the Keychain is slow for a moment
  await s.clock.set(t0 + 60_000) // the minute's token sync starts, and waits on it
  s.session.dumpDelayMs = 0
  expect(await run($, 'main')).toContain('✓ Switched to main')
  await s.clock.advance(1000) // the slow read returns
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-main') // still on main

  const reconnects = s.remote.length
  s.session.unreadable.add(CONFIG) // caught mid-write
  await s.clock.advance(5000)
  s.session.unreadable.delete(CONFIG)
  await s.clock.advance(5000)
  expect(s.remote.length).toBe(reconnects)
})

test('the status line follows the conversation: a compaction shows at once, /model and /usage are fresh, a /clear draws the next one and drops the last one\'s keys', async ($, on) => {
  const s = stage(on)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensAfter: 12_000 }))
  on('command.run', { command: 'model' }, () => ((s.model.id = 'claude-sonnet-4-5'), { text: '' }))
  on('session.end', (_$: any, e: any) => ({ sessionId: e.sessionId }))
  const line = (sid: string) => (s.files[LINE(sid)] ?? '').replace(/\x1b\[\d+m/g, '')
  await start($)

  // The engine still reports the old size to the hook: the compaction's own figure shows.
  await $.session.compact({ trigger: 'manual', messages: [{ role: 'user', text: 'hi', toolUses: [] }] } as any)
  expect(line('sess-1')).toContain('Ctx: 12.0k')
  Object.assign(s.context, { tokens: 40_000, percent: 4 }) // the next turn's reading
  await $.session.measure({ context: {} as any, rateLimits: [], changed: ['context'] })
  expect(line('sess-1')).toContain('Ctx: 40.0k')

  await command($, 'model', 'sonnet')
  expect(line('sess-1')).toContain('Model: Sonnet 4.5')

  await added($, s, 'work', 't-work', 'w@x')
  s.plan['t-work'] = { five_hour: { utilization: 5 } }
  await run($, 'work')
  s.plan['t-work'] = { five_hour: { utilization: 50 } } // used meanwhile on claude.ai
  await s.clock.advance(61_000)
  expect((await command($, 'usage')).text).toContain('50%')

  await $.turn.complete({ reason: 'answer', answer: 'ok', durationMs: 1, isAborted: false, turnId: 't',
    usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 90, cache_creation_input_tokens: 0, model: 'claude-opus-5-5' } } as any)
  expect(s.store['cache:sess-1']).toBeDefined()
  s.session.id = 'sess-2' // /clear: the process goes on under a new id
  await $.session.end({ reason: 'clear', sessionId: 'sess-1', resume: {} } as any)
  await s.clock.advance(1000)
  expect(line('sess-2')).toContain('● work')
  expect(s.store['cache:sess-1']).toBeUndefined()
})

test('/login here moves the row with the shared login: a Keychain read that fails at startup breaks nothing, and /profile back then holds the old one', async ($, on) => {
  const s = stage(on)
  on('command.run', { command: 'login' }, () => (s.signIn('t-work', 'w@x'), { text: '' }))
  s.keychain['cc-swap-login|main'] = JSON.stringify({ creds: creds('t-main'), oauthAccount: { emailAddress: 'me@x' } })
  s.keychain['cc-swap-login|work'] = JSON.stringify({ creds: creds('t-work'), oauthAccount: { emailAddress: 'w@x' } })
  s.session.readFailures = 1 // locked for a moment: not "logged out"
  await start($)
  expect(await run($, 'list')).toContain('● main  me@x · active')
  await command($, 'login')
  expect(s.files['/home/u/.claude/profile-status.txt']).toContain('work')
  expect(await run($, 'main')).toContain('✓ Switched to main') // not "Already on main"
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBe('t-main')
})

test('a Team plan refusing the switch is said in plain words, and nothing moves', async ($, on) => {
  const s = stage(on)
  await start($)
  await added($, s, 'work', 't-work', 'w@x')
  s.session.isTeamPlan = true
  const said = await run($, 'work')
  expect(said).toContain('! On a Team or Enterprise plan')
  expect(said).not.toContain('$.env.set')
  expect(s.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
  expect(await run($, 'list')).toContain('● main  me@x · active')
})
