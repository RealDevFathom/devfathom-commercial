// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GmailAdapter } from './gmail';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../google-gmail', () => ({
  GoogleOAuth2: class {
    setCredentials() {}
  },
  gmailClient: () => ({ users: { messages: { send } } }),
}));
vi.mock('../oauth', () => ({ googleConfig: () => ({}) }));

const sender = 'sender@example.invalid';
const draft = {
  to: ['to@example.invalid'],
  cc: ['cc@example.invalid'],
  subject: 'Message',
  html: 'First\r\nsecond',
};
const adapter = (emailAddress = sender) =>
  new GmailAdapter({ emailAddress, refreshToken: 'synthetic' });

describe('Gmail message headers', () => {
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ data: { id: 'synthetic-message' } });
  });
  for (const ending of ['\r', '\n', '\r\n']) {
    it.each(['from', 'to', 'cc', 'subject'] as const)(
      'refuses a line break in %s before delivery',
      async (field) => {
        const value = 'fixture' + ending;
        const message = { ...draft };
        if (field === 'subject') message.subject = value;
        if (field === 'to' || field === 'cc') message[field] = [...draft[field], value];
        await expect(
          adapter(field === 'from' ? value : sender).sendMessage(message)
        ).rejects.toThrow('line breaks');
        expect(send).not.toHaveBeenCalled();
      }
    );
  }

  it.each(['Plain subject', 'Résumé 📨 '.repeat(20)])(
    'preserves the subject and body on the wire',
    async (subject) => {
      await adapter().sendMessage({ ...draft, subject });
      const raw = Buffer.from(send.mock.calls[0][0].requestBody.raw, 'base64url').toString('utf8');
      const [headers, body] = raw.split('\r\n\r\n');
      expect(body).toBe(draft.html);
      if (subject === 'Plain subject') {
        expect(headers.split('\r\n')).toContain('Subject: Plain subject');
        return;
      }
      const lines = headers
        .split('\r\n')
        .filter((line) => line.startsWith('Subject: ') || line.startsWith(' '));
      expect(lines.length).toBeGreaterThan(1);
      const decoded = lines
        .map((line) => {
          expect(line.length).toBeLessThanOrEqual(76);
          const encoded = line.replace(/^(Subject: | )/, '');
          expect(encoded).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=$/);
          return Buffer.from(encoded.slice(10, -2), 'base64').toString('utf8');
        })
        .join('');
      expect(decoded).toBe(subject);
    }
  );
});
