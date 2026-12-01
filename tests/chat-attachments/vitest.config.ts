import { mergeConfig } from 'vitest/config';
import base from '../../vitest.config';

// This suite uses installed Chromium and runs independently of the unit tests.
export default mergeConfig(base, {
  test: { include: ['tests/chat-attachments/roundtrip.browser.ts'] },
});
