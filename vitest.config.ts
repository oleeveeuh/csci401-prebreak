import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Tests must never require live model credentials.
    env: {
      DEEPSEEK_API_KEY: '',
      ANTHROPIC_API_KEY: '',
    },
  },
});
