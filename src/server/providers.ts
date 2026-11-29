import { appendFileSync, readFileSync } from 'node:fs';
import { unauthorized } from './errors';

export type SentMail = {
  to: string;
  subject: string;
  token?: string;
  code?: string;
};

export interface MailService {
  sendVerificationEmail(to: string, token: string, code?: string): Promise<void>;
  sendPasswordResetEmail(to: string, token: string): Promise<void>;
  sendInvitationEmail(to: string, token: string): Promise<void>;
}

export class MemoryMailService implements MailService {
  sent: SentMail[] = [];

  protected record(mail: SentMail) {
    this.sent.push(mail);
    const mailbox = process.env.TEST_MAILBOX_FILE;
    if (mailbox) appendFileSync(mailbox, `${JSON.stringify(mail)}\n`, { encoding: 'utf8' });
  }

  async sendVerificationEmail(to: string, token: string, code?: string) {
    this.record({ to, subject: 'Verify your EntertabCRM email', token, code });
  }

  async sendPasswordResetEmail(to: string, token: string) {
    this.record({ to, subject: 'Reset your EntertabCRM password', token });
  }

  async sendInvitationEmail(to: string, token: string) {
    this.record({ to, subject: 'EntertabCRM workspace invitation', token });
  }
}

export type GoogleProfile = {
  providerUserId: string;
  email: string;
  emailVerified: boolean;
  firstName: string;
  lastName: string;
};

export interface GoogleAuthProvider {
  verifyCredential(credential: string): Promise<GoogleProfile>;
}

export class FakeGoogleAuthProvider implements GoogleAuthProvider {
  constructor(private readonly profiles = new Map<string, GoogleProfile>()) {}

  addCredential(credential: string, profile: GoogleProfile) {
    this.profiles.set(credential, profile);
  }

  async verifyCredential(credential: string) {
    let profile = this.profiles.get(credential);
    const fixturePath = process.env.TEST_GOOGLE_PROFILES_FILE;
    if (!profile && fixturePath) {
      try {
        const fixtures = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, GoogleProfile>;
        profile = fixtures[credential];
      } catch {
        profile = undefined;
      }
    }
    if (!profile) {
      const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
      if (googleClientId && googleClientId !== 'replace-later' && process.env.NODE_ENV !== 'test') {
        return new LiveGoogleAuthProvider(googleClientId).verifyCredential(credential);
      }
      throw unauthorized('Invalid Google credential.');
    }
    return profile;
  }
}

export class LiveGoogleAuthProvider implements GoogleAuthProvider {
  constructor(private readonly clientId: string) {}

  async verifyCredential(credential: string): Promise<GoogleProfile> {
    if (!credential) throw unauthorized('Invalid Google credential.');
    try {
      const { createRemoteJWKSet, jwtVerify } = await import('jose');
      const jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
      const { payload } = await jwtVerify(credential, jwks, {
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: this.clientId,
      });
      if (typeof payload.sub !== 'string' || typeof payload.email !== 'string') {
        throw unauthorized('Invalid Google credential.');
      }
      return {
        providerUserId: payload.sub,
        email: payload.email,
        emailVerified: Boolean(payload.email_verified),
        firstName: typeof payload.given_name === 'string' && payload.given_name ? payload.given_name : 'Google',
        lastName: typeof payload.family_name === 'string' && payload.family_name ? payload.family_name : 'User',
      };
    } catch {
      throw unauthorized('Invalid Google credential.');
    }
  }
}
