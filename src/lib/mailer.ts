import nodemailer from 'nodemailer';
import type { Config } from '../config.js';
import { AppError, errorCode } from './errors.js';

const TIMEOUT_MS = 10_000;

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Without SMTP_URL, which production requires, messages are printed to the console. */
export function createMailer(config: Pick<Config, 'SMTP_URL' | 'MAIL_FROM' | 'DEMO_MODE'>): Mailer {
  if (config.DEMO_MODE) {
    return {
      send: async () => {
        throw new AppError(503, 'MAIL_UNAVAILABLE', 'The demo does not send email');
      },
    };
  }
  if (!config.SMTP_URL) {
    return {
      send: async ({ to, subject, text }) => console.log(`To: ${to}\nSubject: ${subject}\n${text}`),
    };
  }
  const transport = nodemailer.createTransport({
    url: config.SMTP_URL,
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  return {
    send: async (mail) => {
      try {
        await transport.sendMail({ from: config.MAIL_FROM, ...mail });
      } catch (err) {
        console.error(`Email delivery failed: ${errorCode(err) ?? 'unknown error'}`);
        throw new AppError(503, 'MAIL_UNAVAILABLE', 'The email could not be sent, try again later');
      }
    },
  };
}
