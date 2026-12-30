import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    projects: [
      {
        test: {
          name: 'native-capture',
          environment: 'node',
          include: ['apps/native-capture/src/**/*.test.ts'],
          exclude: ['**/dist/**']
        }
      },
      {
        test: {
          name: 'contracts',
          environment: 'node',
          include: ['packages/contracts/src/**/*.test.ts'],
          exclude: ['**/dist/**']
        }
      },
      {
        test: {
          name: 'api',
          environment: 'node',
          include: ['apps/api/src/**/*.test.ts', 'apps/api/test/**/*.test.ts'],
          exclude: ['**/dist/**']
        }
      },
      {
        test: {
          name: 'web',
          environment: 'jsdom',
          // @moq/hang uses extensionless ESM imports. Resolve them through
          // Vite so playback tests exercise the same Sync as the web build.
          server: { deps: { inline: [/@moq\/(publish|watch|hang|msf)/] } },
          include: ['apps/web/src/**/*.test.tsx'],
          exclude: ['**/dist/**']
        }
      }
    ]
  }
});
