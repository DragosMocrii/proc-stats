import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import type { Reading } from '../types'
import { isUnheldProcPath, procDump, procFilesRun } from './fixtures'

type On = Parameters<TestBody>[1]

const NOW = 100_000_000
const START = { cwd: '/', surface: null, isInteractive: true }
const ran = (stdout: string) => ({ value: { stdout, stderr: '', exitCode: 0, isStdoutTruncated: false, isStderrTruncated: false } })

// Linux /proc as the grep prints it: each pid in `procs.parents` with its parent, 1 MB (peak 2 MB),
// 1 s of CPU, started 10 s ago; any other pid has ended.
const procFilesOf = (parents: Record<number, number>) => (pid: number) =>
  parents[pid] === undefined
    ? undefined
    : {
        stat: `${pid} (x) S ${parents[pid]} 0 0 0 0 0 0 0 0 0 50 50 0 0 0 0 0 0 99000 0 0\n`,
        status: 'VmRSS:\t1024 kB\nVmHWM:\t2048 kB\n',
        cmdline: `cmd${pid}\0--flag\0`,
      }

// A session on `os` under a mocked clock at NOW: the mark it sets (or the refusal), and each reading it
// writes. `answer` gives the output of each other command, by its argv joined with spaces; the grep
// of /proc answers from `procs.parents` (Claude Code, 10, alone by default) and records its pids
// in `procs.asked`. $.fs.read of /proc/<pid> is refused, as Claude Code refuses it, and each path
// read is in `reads`.
const startSession = (on: On, os: 'Linux' | 'Darwin', answer: (argv: string, marks: string[]) => string, isEnvRefused = false) => {
  const statuses: unknown[] = []
  const clock = mock.clock(on, { now: NOW })
  on('session.start', () => ({ cwd: '/' }))
  on('command.register', (_$, e) => ({ value: { command: e.name } }))
  on('ui.status', (_$, e) => {
    statuses.push(e)
    return { value: undefined }
  })
  mock.env(on, {})
  const marks: string[] = []
  on('env.set', (_$, e) => {
    if (isEnvRefused) throw new Error('refused')
    marks.push(`${e.name}=${e.value}`)
    return { value: undefined }
  })
  const readings: Reading[] = []
  on('state.set', { plugin: 'proc-stats', key: 'reading' } as const, (_$, e, next) => {
    readings.push(e.value as Reading)
    return next(e)
  })
  const procs = { parents: { 10: 1 } as Record<number, number>, asked: [] as number[][] }
  const reads: string[] = []
  on('fs.read', (_$, e) => {
    reads.push(e.path)
    if (isUnheldProcPath(e.path)) throw new Error(`proc-stats: $.fs.read(${e.path}) failed: UNHELD`)
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('process.run', (_$, e) => {
    const run = procFilesRun(e.argv)
    if (run) {
      procs.asked.push(run.pids)
      return ran(procDump('1000.00 0', run.pids, procFilesOf(procs.parents)))
    }
    const argv = e.argv.join(' ')
    if (argv === 'uname -s') return ran(`${os}\n`)
    if (argv === 'sh -c echo $PPID') return ran('10\n')
    return ran(answer(argv, marks))
  })

  return { clock, marks, readings, statuses, procs, reads }
}

test('Linux: Claude Code and its children come from one grep, none through $.fs.read; detached processes are off', async ($, on) => {
  // 11 and its child 12 run under Claude Code (10); 13 ends before its files are read; 40 runs outside.
  const { clock, readings, statuses, procs, reads } = startSession(on, 'Linux', () => '99\n  1 0\n 10 1\n 11 10\n 12 11\n 13 10\n 40 1\n 99 10\n')
  procs.parents = { 10: 1, 11: 10, 12: 11, 40: 1 }
  await $.session.start(START)
  await clock.settle()
  await clock.advance(1000)
  const snapshot = readings.at(-1)?.snapshot
  expect(snapshot?.engine).toMatchObject({ rssKb: 1024, peakKb: 2048, uptimeSeconds: 10 })
  expect(snapshot?.children?.map(row => [row.pid, row.depth, row.command, row.rssKb, row.detached ?? false])).toEqual([
    [11, 0, 'cmd11 --flag', 1024, false],
    [12, 1, 'cmd12 --flag', 1024, false],
  ])
  expect([snapshot?.childCount, snapshot?.detachedCount]).toEqual([2, 0])
  expect(snapshot?.detachedOff).toBe("Detached processes are not tracked on Linux: finding them means reading other processes' environments, which Claude Code now restricts.")
  expect(readings.length).toBe(2)
  expect(procs.asked.at(-1)?.toSorted((a, b) => a - b)).toEqual([10, 11, 12, 13])
  expect(reads.filter(isUnheldProcPath)).toEqual([])
  expect(statuses.at(-1)).toMatchObject({ text: expect.stringContaining('mem') })
})

test('Linux: when Claude Code cannot be read, the status line says why', async ($, on) => {
  const { clock, readings, statuses, procs } = startSession(on, 'Linux', () => '99\n 10 1\n')
  procs.parents = {}
  await $.session.start(START)
  await clock.settle()
  expect(readings.at(-1)?.error).toBe('cannot read process 10 on linux: /proc/10 could not be read')
  expect(statuses.at(-1)).toEqual({ text: 'proc-stats: cannot read process 10 on linux: /proc/10 could not be read' })
})

test('Linux: without the process table, Claude Code is still read alone', async ($, on) => {
  const { clock, readings, procs } = startSession(on, 'Linux', () => {
    throw new Error('ps failed')
  })
  await $.session.start(START)
  await clock.settle()
  expect(readings.at(-1)?.snapshot?.engine).toMatchObject({ rssKb: 1024 })
  expect(procs.asked.at(-1)).toEqual([10])
})

test('a reload keeps the session mark it made', async ($, on) => {
  const { clock, marks } = startSession(on, 'Linux', () => '99\n 10 1\n')
  const stored: unknown[] = []
  on('state.set', { plugin: 'proc-stats', key: 'session' } as const, (_$, e, next) => {
    stored.push(e.value)
    return next(e)
  })
  await $.session.start(START)
  await clock.advance(60_000)
  await $.session.start(START)
  await clock.settle()
  expect(marks.length).toBe(2)
  expect(marks[1]).toBe(marks[0])
  expect(stored.length).toBeGreaterThan(0)
  for (const value of stored) expect((value as { startMs: number }).startMs).toBe(NOW)
})

test('macOS: the session mark could not be set: no detached processes, and the reading says why', async ($, on) => {
  const scans: string[] = []
  const { clock, readings } = startSession(
    on,
    'Darwin',
    argv => {
      if (argv.startsWith('ps eww')) scans.push(argv)
      return '99\n 10 1 1024 0:01.00 05:00 claude\n 40 1 2048 0:00.50 00:00 node server.js\n 99 10 100 0:00.00 00:00 ps\n'
    },
    true,
  )
  await $.session.start(START)
  await clock.settle()
  await clock.advance(12_000)
  const snapshot = readings.at(-1)?.snapshot
  expect(snapshot?.detachedOff).toBe('Detached processes are not tracked: the session mark could not be set.')
  expect(snapshot?.detachedCount).toBe(0)
  expect(scans).toEqual([])
})

test('macOS: a pid left out of the scan stays unread and is scanned again', async ($, on) => {
  const scans: string[] = []
  const timer: { now?: () => number } = {}
  const { clock, readings } = startSession(on, 'Darwin', (argv, marks) => {
    if (!argv.startsWith('ps eww')) {
      // 40 and 41 started when the session did, so their elapsed time grows with the clock.
      const age = `00:${String(Math.round(((timer.now?.() ?? NOW) - NOW) / 1000)).padStart(2, '0')}`
      return `99\n 10 1 1024 0:01.00 05:00 claude\n 40 1 2048 0:00.50 ${age} node server.js\n 41 1 512 0:00.00 ${age} sleep 60\n 99 10 100 0:00.00 00:00 ps\n`
    }
    scans.push(argv)
    return scans.length === 1 ? ' 41 sleep 60 HOME=/Users/me\n' : ` 40 node server.js HOME=/Users/me ${marks[0]}\n`
  })
  timer.now = clock.now
  await $.session.start(START)
  await clock.settle()
  await clock.advance(2000)
  expect(readings.at(-1)?.snapshot?.children?.map(row => row.pid)).toEqual([])
  await clock.advance(10_000)
  expect(readings.at(-1)?.snapshot?.children?.map(row => [row.pid, row.detached ?? false])).toEqual([[40, true]])
  expect(scans).toEqual(['ps eww -o pid=,command= -p 40,41', 'ps eww -o pid=,command= -p 40'])
})

test('macOS: one ps eww over the new processes finds the marked ones', async ($, on) => {
  const scans: string[] = []
  const { clock, readings } = startSession(on, 'Darwin', (argv, marks) => {
    if (!argv.startsWith('ps eww')) {
      return '99\n 10 1 1024 0:01.00 05:00 claude\n 40 1 2048 0:00.50 00:00 node server.js\n 41 1 512 0:00.00 00:00 sleep 60\n 99 10 100 0:00.00 00:00 ps\n'
    }
    scans.push(argv)
    return ` 40 node server.js HOME=/Users/me ${marks[0]}\n 41 sleep 60 HOME=/Users/me\n`
  })
  await $.session.start(START)
  await clock.settle()
  await clock.advance(2000)
  const snapshot = readings.at(-1)?.snapshot
  expect(snapshot?.children?.map(row => [row.pid, row.detached ?? false, row.command])).toEqual([[40, true, 'node server.js']])
  expect(readings.length).toBe(2)
  expect(scans).toEqual(['ps eww -o pid=,command= -p 40,41'])
})

const AGENTS = { plugin: 'proc-stats', key: 'agents' } as const
const IS_OPEN = { plugin: 'proc-stats', key: 'isOpen' } as const
const LISTED = [{ id: 'a1', type: 'Explore', description: 'Find the tests', status: 'running' as const }]

// Each agents write the plugin makes.
const watchAgents = (on: On) => {
  const writes: unknown[] = []
  on('state.set', AGENTS, (_$, e, next) => {
    writes.push(e.value)
    return next(e)
  })

  return writes
}

test('agents are kept while the pane is open, written only when they change', async ($, on) => {
  const { clock } = startSession(on, 'Linux', () => '99\n 10 1\n')
  on('state.get', IS_OPEN, () => ({ value: { value: true, version: 1 } }))
  let lists = 0
  on('agent.list', () => {
    lists++
    return { value: LISTED }
  })
  const writes = watchAgents(on)
  await $.session.start(START)
  await clock.settle()
  await clock.advance(3000)
  expect(lists).toBeGreaterThan(1)
  expect(writes).toEqual([[{ id: 'a1', type: 'Explore', description: 'Find the tests', status: 'running' }]])
})

test('agents are not fetched while the pane is closed', async ($, on) => {
  const { clock } = startSession(on, 'Linux', () => '99\n 10 1\n')
  let lists = 0
  on('agent.list', () => {
    lists++
    return { value: LISTED }
  })
  const writes = watchAgents(on)
  await $.session.start(START)
  await clock.settle()
  await clock.advance(3000)
  expect(lists).toBe(0)
  expect(writes).toEqual([])
})

test('a failing agent listing keeps the agents, and the readings and status line still go out', async ($, on) => {
  const { clock, readings, statuses } = startSession(on, 'Linux', () => '99\n 10 1\n')
  on('state.get', IS_OPEN, () => ({ value: { value: true, version: 1 } }))
  on('agent.list', () => {
    throw new Error('unavailable')
  })
  const writes = watchAgents(on)
  await $.session.start(START)
  await clock.settle()
  await clock.advance(3000)
  expect(writes).toEqual([])
  expect(readings.length).toBeGreaterThan(1)
  expect(statuses.length).toBeGreaterThan(1)
})

const MODELS = { plugin: 'proc-stats', key: 'models' } as const

test('models of agents the listing no longer names are dropped while the pane is open; the main conversation stays', async ($, on) => {
  const { clock } = startSession(on, 'Linux', () => '99\n 10 1\n')
  on('state.get', IS_OPEN, () => ({ value: { value: true, version: 1 } }))
  on('agent.list', () => ({ value: LISTED }))
  const use = { model: 'claude-opus-5-5' }
  on('state.get', MODELS, () => ({ value: { value: { '': use, a1: use, gone: use }, version: 1 } }))
  const writes: unknown[] = []
  on('state.set', MODELS, (_$, e, next) => {
    writes.push(e.value)
    return next(e)
  })
  await $.session.start(START)
  await clock.settle()
  await clock.advance(3000)
  expect(writes[0]).toEqual({ '': use, a1: use })
})
