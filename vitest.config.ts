import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    // scrypt is deliberately slow; several logins in one test exceed the 5 s default on a loaded machine.
    testTimeout: 30_000,
  },
});
