import { defineConfig } from 'vitest/config';
import base from '../../vitest.config';

// This suite uses installed Chromium and runs independently of the unit tests.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ['tests/chat-attachments/roundtrip.browser.ts'] },
});
