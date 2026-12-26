import { totalmem } from 'node:os'
import { getHeapStatistics } from 'node:v8'

const MIB = 1_024 * 1_024

/** The memory this process may use: the machine's, or its container's when that is less. */
function availableMemoryBytes(): number {
  const constrained = process.constrainedMemory()
  return constrained > 0 ? Math.min(totalmem(), constrained) : totalmem()
}

/**
 * The young generation V8 adds to the heap limit it reports. It is three
 * semi-spaces, each a 64th of the available memory rounded up to a power of
 * two, and 64 MiB at most: 192 MiB on most machines, 96 in a 2 GiB container.
 */
function youngGenerationBytes(memoryBytes: number): number {
  const semiSpaceMib = 2 ** Math.ceil(Math.log2(memoryBytes / 64 / MIB))
  return 3 * Math.min(64, Math.max(1, semiSpaceMib)) * MIB
}

/**
 * This process's heap limit in bytes, as `--max-old-space-size` counts it:
 * without the young generation. That is the number an operator sets and the
 * one Helio's limits are stated in.
 */
export function heapLimitBytes(
  reported: number = getHeapStatistics().heap_size_limit,
  memoryBytes: number = availableMemoryBytes(),
): number {
  return reported - youngGenerationBytes(memoryBytes)
}
