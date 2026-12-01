import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { MemoryMailService, type SentMail } from './providers';

/** Origin of the user-facing web application; account links must open there. */
function frontendOrigin(): string {
  const configured = process.env.APP_FRONTEND_URL || process.env.APP_URL;
  if (!configured) throw new Error('APP_FRONTEND_URL or APP_URL is required to build account links.');
  return new URL(configured).origin;
}

export function accountMailBody(kind: 'verify' | 'reset' | 'invite', token: string, code?: string): string {
  const link = (path: string) => `${frontendOrigin()}${path}?token=${encodeURIComponent(token)}`;
  if (kind === 'verify') {
    return [
      ...(code ? [`Your verification code is ${code}. It expires in 15 minutes.`, ''] : []),
      'Or open this link within 24 hours to verify your email:',
      link('/verify'),
      '',
      'If you did not create an account, ignore this email.',
    ].join('\r\n');
  }
  if (kind === 'reset') {
    return ['Open this link within 1 hour to choose a new password:', link('/reset-password'), '', 'If you did not ask for this, ignore this email.'].join('\r\n');
  }
  return ['You were invited to an EntertabCRM workspace. Open this link within 7 days to set up your account or sign in with your existing account:', link('/accept-invitation')].join('\r\n');
}

/**
 * Account email delivery. Real delivery reuses the SES/SMTP adapters configured for notifications. Without a real
 * provider, mail is only recorded (tests and local development); in production that is reported as an error.
 * Delivery runs outside the serialized request queue. Callers that need delivery status can await it after committing.
 */
export class AccountMailService extends MemoryMailService {
  async sendVerificationEmail(to: string, token: string, code?: string) {
    this.dispatch({ to, subject: 'Verify your EntertabCRM email', token, code }, () => accountMailBody('verify', token, code));
  }

  async sendPasswordResetEmail(to: string, token: string) {
    this.dispatch({ to, subject: 'Reset your EntertabCRM password', token }, () => accountMailBody('reset', token));
  }

  async sendInvitationEmail(to: string, token: string) {
    this.dispatch({ to, subject: 'EntertabCRM workspace invitation', token }, () => accountMailBody('invite', token));
  }

  /** The invitation is already committed. Report provider acceptance while preserving the shareable link on failure. */
  async deliverInvitationEmail(to: string, token: string) {
    const mail = { to, subject: 'EntertabCRM workspace invitation', token };
    const provider = process.env.NOTIFICATION_EMAIL_PROVIDER;
    if (provider === 'SES' || provider === 'SMTP') return this.deliver(provider, mail, () => accountMailBody('invite', token));
    this.dispatch(mail, () => accountMailBody('invite', token));
    return false;
  }

  private dispatch(mail: SentMail, body: () => string) {
    const provider = process.env.NOTIFICATION_EMAIL_PROVIDER ?? '';
    if (provider !== 'SES' && provider !== 'SMTP') {
      // Secrets stay out of process memory in production unless an explicit test mailbox was configured.
      if (process.env.NODE_ENV !== 'production' || process.env.TEST_MAILBOX_FILE) this.record(mail);
      else console.error('Account email was not sent: set NOTIFICATION_EMAIL_PROVIDER to SES or SMTP.');
      return;
    }
    const send = async () => { await this.deliver(provider, mail, body); };
    try {
      after(send);
    } catch {
      // Outside a request (jobs, scripts) there is no response to wait for.
      void send();
    }
  }

  private async deliver(provider: string, mail: SentMail, body: () => string) {
    const id = randomUUID();
    try {
      const { marketingSender } = await import('./suite/providers');
      const senderAddress = process.env.NOTIFICATION_EMAIL_FROM;
      if (!senderAddress) throw new Error('NOTIFICATION_EMAIL_FROM is not configured.');
      const result = await marketingSender(provider, 'EMAIL').send(
        { workspaceId: 'platform', connectionId: 'account-email', correlationId: id, idempotencyKey: id, secretRef: process.env.NOTIFICATION_EMAIL_SECRET_REF },
        { deliveryId: id, destination: mail.to, senderAddress, subject: mail.subject, body: body() },
      );
      if (!result.accepted) console.error(`Account email ${id} was not accepted: ${result.errorCode ?? 'UNKNOWN'}`);
      return result.accepted;
    } catch (error) {
      // The address, token and code never reach the log.
      console.error(`Account email ${id} failed: ${error instanceof Error ? error.message : 'unknown error'}`);
      return false;
    }
  }
}
