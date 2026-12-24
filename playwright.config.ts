import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  timeout: 240_000,
  expect: {timeout: 10_000},
  use: {
    baseURL: 'http://127.0.0.1:8080',
    browserName: 'chromium',
    channel: process.env.E2E_BROWSER || undefined,
    trace: 'retain-on-failure',
  },
  reporter: 'line',
})
