import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const ALL_TESTS = ['src/**/*.test.{ts,tsx}']

// Files named *.timing.test.ts assert how long something takes. They run one at a
// time after every other file, so load from the rest of the suite cannot fail them.
const TIMING_TESTS = ['src/**/*.timing.test.{ts,tsx}']

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Tailscale Serve terminates private HTTPS and forwards to this loopback dev server.
    allowedHosts: ['home-server.tail083b17.ts.net'],
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
  test: {
    environment: 'node',
    // Only stops a test that hangs. Several acceptance tests simulate months or a
    // full decade, and take a few times longer on a busy machine.
    testTimeout: 60_000,
    // Leaves half the cores free, so long simulations keep well inside their
    // timeout and a few suites can run on one machine at once.
    maxWorkers: '50%',
    projects: [
      {
        extends: true,
        test: {
          name: 'parallel',
          include: ALL_TESTS,
          exclude: [...configDefaults.exclude, ...TIMING_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          name: 'timing',
          include: TIMING_TESTS,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
})
