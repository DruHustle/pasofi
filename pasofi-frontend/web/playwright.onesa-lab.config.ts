import { defineConfig } from '@playwright/test';
// Runs only the Onesa sign-in lab journeys. Start them with
// node pasofi-backend/local-tools/onesa-signin-lab/run.mjs, which provides the
// identity service, the fake issuer and an HTTPS web app at PAMOFI_BASE_URL.
export default defineConfig({ testDir: './tests', testMatch: 'onesa-signin.lab.ts', timeout: 45_000, workers: 1, reporter: 'list',
  use: { baseURL: process.env.PAMOFI_BASE_URL, browserName: 'chromium', ignoreHTTPSErrors: true,
    launchOptions: { executablePath: process.env.PAMOFI_CHROME_PATH } } });
