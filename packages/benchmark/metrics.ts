import { monitorEventLoopDelay } from 'node:perf_hooks'

/** Memory, CPU time and event-loop delay of this process, named after its part in the benchmark. */
export function measureProcess(name: 'server' | 'host') {
  const delay = monitorEventLoopDelay({ resolution: 20 }), started = process.cpuUsage()
  let peakRss = 0, peakHeap = 0
  delay.enable()
  return {
    read: (): Record<string, number> => {
      const memory = process.memoryUsage(), cpu = process.cpuUsage(started)
      peakRss = Math.max(peakRss, memory.rss); peakHeap = Math.max(peakHeap, memory.heapUsed)
      return { [`${name}PeakRssBytes`]: peakRss, [`${name}PeakHeapBytes`]: peakHeap, [`${name}CpuMs`]: (cpu.user + cpu.system) / 1000, [`${name}EventLoopP95Ms`]: delay.percentile(95) / 1e6, [`${name}EventLoopMaxMs`]: delay.max / 1e6 }
    },
    stop: () => delay.disable(),
  }
}
