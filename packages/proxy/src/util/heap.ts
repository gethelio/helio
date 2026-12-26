import { getHeapStatistics } from 'node:v8'

const MIB = 1_024 * 1_024

/**
 * V8 reports its heap limit with the young generation included, which is
 * 192 MiB on 64-bit Node. `--max-old-space-size` does not include it, and that
 * is the number an operator sets and the one Helio's limits are stated in.
 */
const YOUNG_GENERATION_BYTES = 192 * MIB

/** This process's heap limit in bytes, as `--max-old-space-size` counts it. */
export function heapLimitBytes(reported: number = getHeapStatistics().heap_size_limit): number {
  return reported - YOUNG_GENERATION_BYTES
}
