import { AppError } from '../errors';
import type { ChannelConnector, ChannelSendInput, NormalizedChannelEvent } from './channel-connectors';
import {
  EvolutionClient,
  WHATSAPP_WEBHOOK_SECRET_HEADER,
  type EvolutionConnectionState,
} from './evolution-client';
import type { ChannelConnection } from './types';
import { constantTimeEqual, decryptWhatsappSecret, getEvolutionConfig } from './whatsapp-config';

export const WHATSAPP_WEB_PROVIDER_KEY = 'WHATSAPP_WEB';

export type EvolutionClientFactory = () => EvolutionClient;

export type ParsedEvolutionWebhook = {
  event: string;
  instance: string | null;
  data: unknown;
  dateTime: Date;
  sender: string | null;
};

/**
 * ChannelConnector implementation for WHATSAPP_WEB (Evolution API / Baileys).
 * Outbound messages use the per-connection Evolution instance and encrypted token.
 */
export class EvolutionChannelConnector implements ChannelConnector {
  private clientFactory: EvolutionClientFactory;

  constructor(clientFactory: EvolutionClientFactory = () => EvolutionClient.fromConfig(getEvolutionConfig())) {
    this.clientFactory = clientFactory;
  }

  setClientFactory(factory: EvolutionClientFactory) {
    this.clientFactory = factory;
  }

  getClient(): EvolutionClient {
    return this.clientFactory();
  }

  key() {
    return WHATSAPP_WEB_PROVIDER_KEY;
  }

  async verifyInbound(): Promise<unknown> {
    throw new AppError(
      'CHANNEL_PROVIDER_VERIFICATION_FAILED',
      'WHATSAPP_WEB inbound webhooks require per-connection secret verification.',
      401,
    );
  }

  normalizeInbound(): NormalizedChannelEvent {
    throw new AppError(
      'CHANNEL_EVENT_INVALID',
      'WHATSAPP_WEB events must be processed through the Evolution inbound handler.',
      400,
    );
  }

  async sendMessage(input: ChannelSendInput): Promise<{ externalMessageId: string; status: 'SENT' | 'DELIVERED' }> {
    const connection = input.connection;
    if (!connection?.evolutionInstanceName) {
      throw new AppError(
        'CHANNEL_SEND_FAILED',
        'WhatsApp Web connection is missing its Evolution instance configuration.',
        409,
      );
    }
    const recipient = (input.recipient ?? '').trim();
    if (!recipient) {
      throw new AppError(
        'CHANNEL_SEND_FAILED',
        'Conversation is missing a recipient phone number for WhatsApp delivery.',
        400,
      );
    }

    const instanceToken = connection.encryptedToken
      ? decryptWhatsappSecret(connection.encryptedToken)
      : undefined;
    const client = this.clientFactory();

    if (input.media) {
      const result = await client.sendMediaMessage(
        connection.evolutionInstanceName,
        {
          number: recipient,
          mediatype: input.media.mediatype,
          media: input.media.media,
          mimetype: input.media.mimetype,
          caption: input.media.caption ?? (input.text || undefined),
          fileName: input.media.fileName,
        },
        instanceToken,
      );
      return { externalMessageId: result.key.id, status: 'SENT' };
    }

    const result = await client.sendTextMessage(
      connection.evolutionInstanceName,
      { number: recipient, text: input.text },
      instanceToken,
    );
    return { externalMessageId: result.key.id, status: 'SENT' };
  }

  capabilities() {
    return { deliveryStates: ['SENT', 'DELIVERED', 'READ', 'FAILED'], media: true };
  }
}

function getHeaderInsensitive(headers: Record<string, string>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.length > 0) {
      return v;
    }
  }
  return null;
}

/**
 * Verifies the per-connection webhook secret from the `x-whatsapp-webhook-secret` header
 * using constant-time comparison.
 */
export function verifyEvolutionWebhookSecret(
  connection: ChannelConnection,
  headers: Record<string, string>,
): void {
  if (!connection.encryptedWebhookSecret) {
    throw new AppError('CHANNEL_PROVIDER_VERIFICATION_FAILED', 'Channel provider verification failed.', 401);
  }
  let expected: string;
  try {
    expected = decryptWhatsappSecret(connection.encryptedWebhookSecret);
  } catch {
    throw new AppError('CHANNEL_PROVIDER_VERIFICATION_FAILED', 'Channel provider verification failed.', 401);
  }
  const provided = getHeaderInsensitive(headers, WHATSAPP_WEBHOOK_SECRET_HEADER);

  if (!provided || !constantTimeEqual(provided, expected)) {
    throw new AppError('CHANNEL_PROVIDER_VERIFICATION_FAILED', 'Channel provider verification failed.', 401);
  }
}

export function parseEvolutionWebhookPayload(rawBody: string, fallbackNow: Date): ParsedEvolutionWebhook {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new AppError('CHANNEL_EVENT_INVALID', 'Channel webhook payload is not valid JSON.', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AppError('CHANNEL_EVENT_INVALID', 'Channel webhook payload must be an object.', 400);
  }
  const obj = parsed as Record<string, unknown>;
  const rawEvent = typeof obj.event === 'string' ? obj.event.trim() : '';
  if (!rawEvent) {
    throw new AppError('CHANNEL_EVENT_INVALID', 'Webhook event name is required.', 400);
  }
  const event = rawEvent.replace(/[.-]/g, '_').toUpperCase();
  const instance = typeof obj.instance === 'string' && obj.instance.trim() ? obj.instance.trim() : null;
  const sender = typeof obj.sender === 'string' && obj.sender.trim() ? obj.sender.trim() : null;
  const dateCandidate = typeof obj.date_time === 'string' ? new Date(obj.date_time) : null;
  const dateTime =
    dateCandidate && !Number.isNaN(dateCandidate.getTime()) ? dateCandidate : fallbackNow;

  return { event, instance, data: obj.data, dateTime, sender };
}

export function mapEvolutionStateToConnectionStatus(
  state: EvolutionConnectionState | null | undefined,
): 'PENDING_QR' | 'ACTIVE' | 'DISCONNECTED' {
  const normalized = String(state ?? '').trim().toLowerCase();
  if (normalized === 'open') return 'ACTIVE';
  if (normalized === 'connecting') return 'PENDING_QR';
  return 'DISCONNECTED';
}

export function extractPhoneFromJid(jid: string | null | undefined): string | null {
  if (!jid || typeof jid !== 'string') return null;
  const trimmed = jid.trim();
  if (
    !trimmed ||
    trimmed === 'status@broadcast' ||
    trimmed.endsWith('@broadcast') ||
    trimmed.endsWith('@newsletter') ||
    trimmed.endsWith('@g.us')
  ) {
    return null;
  }
  const beforeAt = trimmed.split('@')[0] ?? '';
  const beforeDevice = beforeAt.split(':')[0] ?? '';
  const digits = beforeDevice.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 16) return null;
  return digits;
}

export function extractWhatsappMessageContent(rawMessage: unknown): {
  text: string;
  messageType: string;
} {
  if (!rawMessage || typeof rawMessage !== 'object') {
    return { text: '', messageType: 'TEXT' };
  }
  let msg = rawMessage as Record<string, unknown>;

  // Unwrap Baileys ephemeral / view-once / documentWithCaption envelopes
  const ephemeral = msg.ephemeralMessage as { message?: Record<string, unknown> } | undefined;
  if (ephemeral?.message && typeof ephemeral.message === 'object') {
    msg = ephemeral.message;
  }
  const viewOnce = (msg.viewOnceMessage ?? msg.viewOnceMessageV2) as
    | { message?: Record<string, unknown> }
    | undefined;
  if (viewOnce?.message && typeof viewOnce.message === 'object') {
    msg = viewOnce.message;
  }
  const docWithCaption = msg.documentWithCaptionMessage as
    | { message?: Record<string, unknown> }
    | undefined;
  if (docWithCaption?.message && typeof docWithCaption.message === 'object') {
    msg = docWithCaption.message;
  }

  if (typeof msg.conversation === 'string') {
    return { text: msg.conversation, messageType: 'TEXT' };
  }
  const extended = msg.extendedTextMessage as { text?: string } | undefined;
  if (extended && typeof extended.text === 'string') {
    return { text: extended.text, messageType: 'TEXT' };
  }
  const image = msg.imageMessage as { caption?: string } | undefined;
  if (image) {
    return { text: typeof image.caption === 'string' && image.caption ? image.caption : '[Image]', messageType: 'IMAGE' };
  }
  const video = msg.videoMessage as { caption?: string } | undefined;
  if (video) {
    return { text: typeof video.caption === 'string' && video.caption ? video.caption : '[Video]', messageType: 'VIDEO' };
  }
  const doc = msg.documentMessage as { caption?: string; fileName?: string; title?: string } | undefined;
  if (doc) {
    const label = doc.caption || doc.fileName || doc.title || '[Document]';
    return { text: String(label), messageType: 'DOCUMENT' };
  }
  if (msg.audioMessage) {
    const transcript = typeof msg.speechToText === 'string' ? msg.speechToText : '';
    return { text: transcript || '[Audio]', messageType: 'AUDIO' };
  }
  if (msg.stickerMessage) {
    return { text: '[Sticker]', messageType: 'STICKER' };
  }
  const location = msg.locationMessage as { name?: string; address?: string } | undefined;
  if (location) {
    return { text: location.name || location.address || '[Location]', messageType: 'LOCATION' };
  }
  const contact = msg.contactMessage as { displayName?: string } | undefined;
  if (contact) {
    return { text: contact.displayName || '[Contact]', messageType: 'CONTACT' };
  }
  const buttons = msg.buttonsResponseMessage as { selectedDisplayText?: string } | undefined;
  if (buttons?.selectedDisplayText) {
    return { text: buttons.selectedDisplayText, messageType: 'TEXT' };
  }
  const list = msg.listResponseMessage as { title?: string } | undefined;
  if (list?.title) {
    return { text: list.title, messageType: 'TEXT' };
  }
  return { text: '', messageType: 'TEXT' };
}

export function mapEvolutionAckStatus(
  rawStatus: unknown,
): 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | null {
  if (typeof rawStatus === 'number') {
    if (rawStatus === 0) return 'FAILED';
    if (rawStatus === 2) return 'SENT';
    if (rawStatus === 3) return 'DELIVERED';
    if (rawStatus === 4 || rawStatus === 5) return 'READ';
    return null;
  }
  if (typeof rawStatus === 'string') {
    const normalized = rawStatus.trim().toUpperCase();
    if (normalized === 'ERROR' || normalized === 'FAILED') return 'FAILED';
    if (normalized === 'SERVER_ACK' || normalized === 'SENT') return 'SENT';
    if (normalized === 'DELIVERY_ACK' || normalized === 'DELIVERED') return 'DELIVERED';
    if (normalized === 'READ' || normalized === 'PLAYED') return 'READ';
  }
  return null;
}

export function deliveryStatusRank(status: string | null | undefined): number {
  switch (status) {
    case 'QUEUED':
    case 'SENDING':
      return 0;
    case 'SENT':
      return 1;
    case 'DELIVERED':
      return 2;
    case 'READ':
      return 3;
    default:
      return -1;
  }
}

export function splitDisplayName(
  pushName: string | null | undefined,
  phoneDigits: string,
): { firstName: string; lastName: string } {
  const cleaned = (pushName ?? '').trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    return { firstName: 'WhatsApp', lastName: `+${phoneDigits}` };
  }
  const parts = cleaned.split(' ');
  if (parts.length === 1) {
    return { firstName: parts[0].slice(0, 80), lastName: `+${phoneDigits}` };
  }
  return {
    firstName: parts[0].slice(0, 80),
    lastName: parts.slice(1).join(' ').slice(0, 80),
  };
}
