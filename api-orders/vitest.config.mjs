import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

// Tests run in local Miniflare (workerd) with local D1 + R2. Nothing remote.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            PLAY_MODE: 'mock',
            MAIL_MODE: 'mock',
            ORDER_SIGNING_KEY: 'test-only-key-0123456789abcdef0123456789',
          },
        },
      }),
    ],
    test: { include: ['test/**/*.test.js'], setupFiles: ['./test/setup.js'] },
  };
});
