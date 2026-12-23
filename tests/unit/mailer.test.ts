import { createServer, type AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { createMailer } from '../../src/lib/mailer.js';

const mail = { to: 'user@example.test', subject: 'Hello', text: 'Registration code: abc' };
afterEach(() => vi.restoreAllMocks());

it('delivers messages through SMTP', async () => {
  let received = '';
  const server = createServer((socket) => {
    let inData = false;
    socket.write('220 test\r\n');
    socket.on('data', (chunk) => {
      const input = chunk.toString();
      received += input;
      if (inData) {
        if (!received.includes('\r\n.\r\n')) return;
        inData = false;
        socket.write('250 queued\r\n');
      } else if (input.startsWith('DATA')) {
        inData = true;
        socket.write('354 go\r\n');
      } else if (input.startsWith('QUIT')) socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const mailer = createMailer({
    SMTP_URL: `smtp://127.0.0.1:${port}`,
    MAIL_FROM: 'a@booking.test',
    DEMO_MODE: false,
  });
  await mailer.send(mail);
  expect(received).toContain('RCPT TO:<user@example.test>');
  expect(received).toContain('Registration code: abc');
  server.close();
});

it('answers 503 when the SMTP server is unavailable', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const mailer = createMailer({
    SMTP_URL: 'smtp://127.0.0.1:1',
    MAIL_FROM: 'a@booking.test',
    DEMO_MODE: false,
  });
  await expect(mailer.send(mail)).rejects.toMatchObject({ statusCode: 503 });
  expect(logged.mock.calls.flat().join()).not.toContain(mail.to);
});

it('refuses to send email in the demo', async () => {
  const mailer = createMailer({
    SMTP_URL: undefined,
    MAIL_FROM: 'a@booking.test',
    DEMO_MODE: true,
  });
  await expect(mailer.send(mail)).rejects.toMatchObject({ statusCode: 503 });
});
