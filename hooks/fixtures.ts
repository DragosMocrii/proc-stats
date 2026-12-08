// Shared test data: a process, and Claude Code's own figures.

import type { AgentInfo } from 'claude-code'

import type { Proc, ProcFiles } from './stats'

export const MB = 1024

export const proc = (pid: number, ppid: number, extra: Partial<Proc> = {}): Proc => ({
  pid,
  ppid,
  command: `cmd${pid}`,
  rssKb: 10 * MB,
  cpuSeconds: 0,
  uptimeSeconds: 100,
  ...extra,
})

export const engine = { rssKb: 484 * MB, peakKb: 530 * MB, cpuSeconds: 1, uptimeSeconds: 60 }

// /proc/<pid>/stat with its state and start (clock ticks since boot); the name holds parentheses.
export const statLine = (pid: number, state: string, startTicks: number) =>
  `${pid} (my (odd) name) ${state} 1 ${Array.from({ length: 17 }, () => '0').join(' ')} ${startTicks} 0 0`

// What procFilesArgv's grep prints: /proc/uptime, then each pid's files as `files` gives them, every
// line led by its path; a pid it gives none for has ended and prints nothing.
export const procDump = (uptime: string, pids: number[], files: (pid: number) => ProcFiles | undefined) => {
  const lines = (path: string, text: string | undefined) =>
    text === undefined || text === '' ? [] : text.replace(/\n$/, '').split('\n').map(line => `${path}:${line}`)

  return [
    ...lines('/proc/uptime', uptime),
    ...pids.flatMap(pid => {
      const { stat, status, cmdline } = files(pid) ?? {}

      return [...lines(`/proc/${pid}/stat`, stat), ...lines(`/proc/${pid}/status`, status), ...lines(`/proc/${pid}/cmdline`, cmdline)]
    }),
  ]
    .map(line => `${line}\n`)
    .join('')
}

// The pids of a procFilesArgv run, or null for any other command.
export const procFilesRun = (argv: readonly string[]) =>
  argv[0] === 'grep' && argv.includes('/proc/uptime')
    ? { pids: [...new Set(argv.flatMap(arg => /^\/proc\/(\d+)\//.exec(arg)?.[1] ?? []).map(Number))] }
    : null

// Claude Code refuses a mod's $.fs.read of /proc/<pid> (and /proc/self) for processes it did not start.
export const isUnheldProcPath = (path: string) => /^\/proc\/(\d+|self|thread-self)\//.test(path)

// One running agent as $.agent.list gives it: what a test names, the rest filled in.
export const agentInfo = (fields: Pick<AgentInfo, 'id' | 'type' | 'description'> & Partial<AgentInfo>): AgentInfo => ({
  status: 'running',
  kind: 'local_agent',
  taskStatus: 'running',
  label: fields.description,
  startTime: 0,
  cwd: '/',
  tokenCount: 0,
  tokenSamples: [],
  hasRow: false,
  ...fields,
})
