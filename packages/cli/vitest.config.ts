import { defineConfig } from 'vitest/config';

// Unlocking a key is slow on purpose (scrypt), and some tests sign many times.
export default defineConfig({ test: { testTimeout: 30_000 } });
