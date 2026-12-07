import { expect, mock, test } from 'claude-code/testing'

const start = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

test('registers a scoped command and wakes on a fresh delivery', async ($, on) => {
  const clock = mock.clock(on)
  mock.store(on)
  const calls: string[][] = []
  let cursor = 1
  const prompts: Array<{ text: string; asUser?: boolean }> = []
  let submitted!: () => void
  const submission = new Promise<void>(resolve => { submitted = resolve })
  const tools: string[] = []
  on('session.start', () => ({ cwd: '/work' }))
  on('session.id', () => ({ value: 'claude-test-a' }))
  on('session.turns', () => ({ value: 1 }))
  on('command.register', () => ({ value: undefined }))
  on('tool.register', (_, e) => { tools.push(e.name); return { value: undefined } })
  on('env.get', () => ({ value: '/tmp/fixture/agent-pr-alerts' }))
  on('ui.status', () => ({ value: undefined }))
  on('session.info', () => ({ value: { state: { status: 'idle' } } } as never))
  on('prompt.submit', (_, e) => { prompts.push(e); submitted(); return { text: e.text } })
  on('process.run', (_, { argv }) => {
    calls.push([...argv])
    const after = argv.indexOf('--after')
    const delta = after >= 0 && Number(argv[after + 1]) < cursor ? 1 : 0
    const result = argv[1] === 'watch' ? { id: 123 }
      : { cursor, unread: cursor, active_watches: 1, new_unread: delta, paused: false }
    return { value: { exitCode: 0, stderr: '', stdout: JSON.stringify(result) } }
  })
  await $.session.start(start)
  expect(tools).toEqual(['watch', 'inbox'])
  const status = () => $.command.run({ command: 'pr-alerts', args: 'status' })
  expect((await status()).text).toContain('1 unread')
  expect(prompts).toEqual([]) // Existing unread does not start a turn.
  const watch = await $.command.run({ command: 'pr-alerts', args: 'watch acme/demo#1' })
  expect(watch.text).toContain('Added watch #123')
  expect(calls.every(argv => argv.at(-1) === 'claude:claude-test-a')).toBe(true)
  cursor = 2
  await clock.advance(5_001)
  await submission
  expect(prompts.length).toBe(1)
  expect(prompts[0].text).toContain('operator’s existing instructions')
  expect(prompts[0].asUser).not.toBe(true)
})

test('never mounts a live receiver for a headless session', async ($, on) => {
  const clock = mock.clock(on)
  let calls = 0
  on('session.start', () => ({ cwd: '/work' }))
  on('command.register', () => { calls++; return { value: undefined } })
  on('process.run', () => { calls++; return { deny: 'not expected' } })
  await $.session.start({ ...start, isInteractive: false, surface: null })
  await clock.advance(10_000)
  expect(calls).toBe(0)
})
