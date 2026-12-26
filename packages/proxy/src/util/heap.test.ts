import { describe, it, expect } from 'vitest'
import { getHeapStatistics } from 'node:v8'
import { heapLimitBytes } from './heap.js'
import { limiterKeyCapacity } from './key-capacity.js'

const MIB = 1_024 * 1_024

describe('heapLimitBytes', () => {
  // What Node 24 reports at --max-old-space-size=640 on a machine or in a
  // container with that much memory.
  it.each([
    [1_024, 688],
    [1_536, 736],
    [2_048, 736],
    [3_072, 832],
    [4_096, 832],
    [16_384, 832],
  ])('reads 640 MiB back with %i MiB of memory', (memoryMib, reportedMib) => {
    const heap = heapLimitBytes(reportedMib * MIB, memoryMib * MIB)
    expect(heap / MIB).toBe(640)
    expect(limiterKeyCapacity(heap)).toBe(12_500)
  })

  it('never reads more than there is in a very small container', () => {
    expect(heapLimitBytes(643 * MIB, 512 * MIB) / MIB).toBeLessThanOrEqual(640)
  })

  it('reads this process when it is given nothing', () => {
    const reported = getHeapStatistics().heap_size_limit
    expect(heapLimitBytes()).toBeLessThan(reported)
    expect(heapLimitBytes()).toBeGreaterThanOrEqual(reported - 192 * MIB)
  })
})
