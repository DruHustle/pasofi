import {defineConfig} from '@playwright/test';
import base from './playwright.config';
// Real services and databases answer here, so a busy runner gets more than the default five seconds.
export default defineConfig(base,{expect:{timeout:20_000},testMatch:['**/agent-payments.integration.ts','**/ecocash-manual.integration.ts'],outputDir:'test-results/payment-service'});
