import { configDefaults, defineConfig } from 'vitest/config'

const MEMORY_TESTS = 'src/__tests__/memory-exhaustion.test.ts'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'proxy',
          exclude: [...configDefaults.exclude, MEMORY_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        // Runs once the first group is done: it loads the machine enough to
        // disturb tests that measure time.
        extends: true,
        test: {
          name: 'memory',
          include: [MEMORY_TESTS],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
})
