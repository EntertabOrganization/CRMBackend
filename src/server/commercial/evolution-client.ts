import { AppError } from '../errors';
import { getEvolutionConfig, type EvolutionConfig } from './whatsapp-config';

export const WHATSAPP_WEBHOOK_SECRET_HEADER = 'x-whatsapp-webhook-secret';

export type EvolutionWebhookEvent =
  | 'QRCODE_UPDATED'
  | 'MESSAGES_UPSERT'
  | 'MESSAGES_UPDATE'
  | 'CONNECTION_UPDATE';

export const DEFAULT_WHATSAPP_WEBHOOK_EVENTS: EvolutionWebhookEvent[] = [
  'QRCODE_UPDATED',
  'MESSAGES_UPSERT',
  'MESSAGES_UPDATE',
  'CONNECTION_UPDATE',
];

export type EvolutionConnectionState = 'open' | 'connecting' | 'close' | 'refused' | string;

export type EvolutionCreateInstanceResponse = {
  instance: {
    instanceName: string;
    instanceId: string;
    integration?: string;
    status?: string;
  };
  hash?: string;
  qrcode?: {
    count?: number;
    pairingCode?: string | null;
    base64?: string;
    code?: string;
  };
};

export type EvolutionConnectResponse = {
  state?: EvolutionConnectionState;
  base64: string | null;
  code: string | null;
  pairingCode: string | null;
  count?: number;
};

export type EvolutionConnectionStateResponse = {
  instance: {
    instanceName: string;
    state: EvolutionConnectionState;
  };
};

export type EvolutionMessageResponse = {
  key: {
    remoteJid: string;
    fromMe: boolean;
    id: string;
  };
  pushName?: string;
  status?: string;
  message?: Record<string, unknown>;
  messageType?: string;
  messageTimestamp?: number | string;
  instanceId?: string;
};

export type EvolutionMediaType = 'image' | 'document' | 'video' | 'audio';

export type EvolutionSendMediaInput = {
  number: string;
  mediatype: EvolutionMediaType;
  media: string;
  mimetype?: string;
  caption?: string;
  fileName?: string;
  delay?: number;
};

export type EvolutionClientOptions = {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

const DEFAULT_TIMEOUT_MS = 15_000;

function extractErrorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const response = obj.response as Record<string, unknown> | undefined;
  const candidate = response?.message ?? obj.message ?? obj.error;
  if (Array.isArray(candidate) && candidate.length > 0) {
    return candidate.map((item) => String(item)).join('; ').slice(0, 300);
  }
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim().slice(0, 300);
  }
  return null;
}

function isAbortOrTimeout(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: string }).name ?? '';
  const code = (error as { code?: string }).code ?? '';
  return name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR';
}

function sanitizeMessage(message: string, secrets: Array<string | undefined>): string {
  let result = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result;
}

/**
 * Typed HTTP client for CRMWhatsapp (Evolution API v2 / Baileys).
 * Endpoints and payload shapes match CRMWhatsapp src/api/routes, src/api/dto,
 * and src/api/integrations/event/webhook.
 */
export class EvolutionClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: EvolutionClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  static fromConfig(config: EvolutionConfig = getEvolutionConfig(), fetchImpl?: typeof fetch): EvolutionClient {
    return new EvolutionClient({
      baseUrl: config.apiUrl,
      apiKey: config.apiKey,
      fetchImpl,
    });
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options?: {
      body?: unknown;
      apiKeyOverride?: string;
      secretsToRedact?: Array<string | undefined>;
    },
  ): Promise<T> {
    const key = options?.apiKeyOverride || this.apiKey;
    const secrets = [this.apiKey, options?.apiKeyOverride, ...(options?.secretsToRedact ?? [])];
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      apikey: key,
      accept: 'application/json',
    };
    let serializedBody: string | undefined;
    if (options?.body !== undefined) {
      headers['content-type'] = 'application/json';
      serializedBody = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: serializedBody,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (isAbortOrTimeout(error)) {
        throw new AppError('EVOLUTION_TIMEOUT', 'WhatsApp provider request timed out.', 504);
      }
      throw new AppError('EVOLUTION_UNAVAILABLE', 'WhatsApp provider is currently unreachable.', 503);
    }

    const rawText = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const detail = extractErrorMessage(parsed);
      const safeDetail = detail ? sanitizeMessage(detail, secrets) : null;
      if (response.status === 401 || response.status === 403) {
        throw new AppError('EVOLUTION_AUTH_FAILED', 'WhatsApp provider rejected API credentials.', 502);
      }
      if (response.status === 404) {
        throw new AppError(
          'EVOLUTION_INSTANCE_NOT_FOUND',
          safeDetail ?? 'WhatsApp instance was not found.',
          404,
        );
      }
      if (response.status === 429) {
        throw new AppError('EVOLUTION_RATE_LIMITED', 'WhatsApp provider rate limit exceeded.', 429);
      }
      if (response.status === 400 || response.status === 422) {
        throw new AppError(
          'EVOLUTION_BAD_REQUEST',
          safeDetail ?? 'WhatsApp provider rejected the request.',
          400,
        );
      }
      throw new AppError(
        'EVOLUTION_UPSTREAM_ERROR',
        safeDetail ?? `WhatsApp provider returned HTTP ${response.status}.`,
        502,
      );
    }

    return (parsed ?? {}) as T;
  }

  /** POST /instance/create (integration: WHATSAPP-BAILEYS) */
  async createInstance(input: {
    instanceName: string;
    token?: string;
    number?: string;
    qrcode?: boolean;
  }): Promise<EvolutionCreateInstanceResponse> {
    const body: Record<string, unknown> = {
      instanceName: input.instanceName,
      integration: 'WHATSAPP-BAILEYS',
      qrcode: input.qrcode ?? false,
    };
    if (input.token) body.token = input.token;
    if (input.number) body.number = input.number;

    const data = await this.request<EvolutionCreateInstanceResponse>('POST', '/instance/create', {
      body,
      secretsToRedact: [input.token],
    });
    if (!data?.instance?.instanceName) {
      throw new AppError('EVOLUTION_UPSTREAM_ERROR', 'WhatsApp provider returned an invalid createInstance payload.', 502);
    }
    return data;
  }

  /** GET /instance/connect/:instanceName (optional ?number=... for pairing code) */
  async connectInstance(
    instanceName: string,
    options?: { number?: string; instanceToken?: string },
  ): Promise<EvolutionConnectResponse> {
    const query = options?.number ? `?number=${encodeURIComponent(options.number)}` : '';
    const data = await this.request<Record<string, unknown>>(
      'GET',
      `/instance/connect/${encodeURIComponent(instanceName)}${query}`,
      { apiKeyOverride: options?.instanceToken },
    );

    if (data?.error === true) {
      const msg = extractErrorMessage(data) ?? 'Failed to connect WhatsApp instance.';
      throw new AppError('EVOLUTION_CONNECT_FAILED', sanitizeMessage(msg, [this.apiKey, options?.instanceToken]), 502);
    }

    const instanceObj = data?.instance as { state?: string; status?: string } | undefined;
    const qrObj = (data?.qrcode ?? data) as {
      base64?: string | null;
      code?: string | null;
      pairingCode?: string | null;
      count?: number;
    };

    return {
      state: instanceObj?.state ?? instanceObj?.status,
      base64: typeof qrObj?.base64 === 'string' && qrObj.base64 ? qrObj.base64 : null,
      code: typeof qrObj?.code === 'string' && qrObj.code ? qrObj.code : null,
      pairingCode: typeof qrObj?.pairingCode === 'string' && qrObj.pairingCode ? qrObj.pairingCode : null,
      count: typeof qrObj?.count === 'number' ? qrObj.count : undefined,
    };
  }

  /** GET /instance/connectionState/:instanceName */
  async getConnectionState(
    instanceName: string,
    instanceToken?: string,
  ): Promise<EvolutionConnectionStateResponse> {
    const data = await this.request<EvolutionConnectionStateResponse>(
      'GET',
      `/instance/connectionState/${encodeURIComponent(instanceName)}`,
      { apiKeyOverride: instanceToken },
    );
    return {
      instance: {
        instanceName: data?.instance?.instanceName ?? instanceName,
        state: data?.instance?.state ?? 'close',
      },
    };
  }

  /** DELETE /instance/logout/:instanceName */
  async logoutInstance(instanceName: string, instanceToken?: string): Promise<{ status: string; error: boolean }> {
    return this.request<{ status: string; error: boolean }>(
      'DELETE',
      `/instance/logout/${encodeURIComponent(instanceName)}`,
      { apiKeyOverride: instanceToken },
    );
  }

  /** DELETE /instance/delete/:instanceName */
  async deleteInstance(instanceName: string): Promise<{ status: string; error: boolean }> {
    return this.request<{ status: string; error: boolean }>(
      'DELETE',
      `/instance/delete/${encodeURIComponent(instanceName)}`,
    );
  }

  /**
   * POST /webhook/set/:instanceName
   * Configures per-instance webhook targeting `${publicApiUrl}/api/v1/contact-center/connections/{connectionId}/events`
   * with the per-connection secret in `x-whatsapp-webhook-secret`.
   */
  async setInstanceWebhook(
    instanceName: string,
    input: {
      connectionId: string;
      publicApiUrl: string;
      webhookSecret: string;
      events?: EvolutionWebhookEvent[];
      byEvents?: boolean;
      base64?: boolean;
      instanceToken?: string;
    },
  ): Promise<unknown> {
    const webhookUrl = `${input.publicApiUrl.replace(/\/+$/, '')}/api/v1/contact-center/connections/${encodeURIComponent(input.connectionId)}/events`;
    return this.request<unknown>(
      'POST',
      `/webhook/set/${encodeURIComponent(instanceName)}`,
      {
        apiKeyOverride: input.instanceToken,
        secretsToRedact: [input.webhookSecret],
        body: {
          webhook: {
            enabled: true,
            url: webhookUrl,
            headers: {
              [WHATSAPP_WEBHOOK_SECRET_HEADER]: input.webhookSecret,
            },
            byEvents: input.byEvents ?? false,
            base64: input.base64 ?? false,
            events: input.events ?? DEFAULT_WHATSAPP_WEBHOOK_EVENTS,
          },
        },
      },
    );
  }

  /** POST /message/sendText/:instanceName */
  async sendTextMessage(
    instanceName: string,
    input: { number: string; text: string; delay?: number; linkPreview?: boolean },
    instanceToken?: string,
  ): Promise<EvolutionMessageResponse> {
    const body: Record<string, unknown> = {
      number: input.number,
      text: input.text,
    };
    if (input.delay !== undefined) body.delay = input.delay;
    if (input.linkPreview !== undefined) body.linkPreview = input.linkPreview;

    const data = await this.request<EvolutionMessageResponse>(
      'POST',
      `/message/sendText/${encodeURIComponent(instanceName)}`,
      { body, apiKeyOverride: instanceToken },
    );
    if (!data?.key?.id) {
      throw new AppError('EVOLUTION_UPSTREAM_ERROR', 'WhatsApp provider did not return a message ID.', 502);
    }
    return data;
  }

  /** POST /message/sendMedia/:instanceName */
  async sendMediaMessage(
    instanceName: string,
    input: EvolutionSendMediaInput,
    instanceToken?: string,
  ): Promise<EvolutionMessageResponse> {
    const body: Record<string, unknown> = {
      number: input.number,
      mediatype: input.mediatype,
      media: input.media,
    };
    if (input.mimetype) body.mimetype = input.mimetype;
    if (input.caption !== undefined) body.caption = input.caption;
    if (input.fileName) body.fileName = input.fileName;
    if (input.delay !== undefined) body.delay = input.delay;

    const data = await this.request<EvolutionMessageResponse>(
      'POST',
      `/message/sendMedia/${encodeURIComponent(instanceName)}`,
      { body, apiKeyOverride: instanceToken },
    );
    if (!data?.key?.id) {
      throw new AppError('EVOLUTION_UPSTREAM_ERROR', 'WhatsApp provider did not return a message ID.', 502);
    }
    return data;
  }
}
