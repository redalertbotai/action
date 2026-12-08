import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Suites must run fully offline: no live network, GitHub API or SaaS calls.
    restoreMocks: true,
    clearMocks: true,
  },
});
