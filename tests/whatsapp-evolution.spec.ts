import {
  decryptWhatsappSecret,
  encryptWhatsappSecret,
  EvolutionClient,
  getEvolutionConfig,
  WHATSAPP_WEBHOOK_SECRET_HEADER,
  WHATSAPP_WEB_PROVIDER_KEY,
} from '../src/server/commercial';
import { actorOf, addMember, expectAppError, fullApp, otherTenant } from './support/domain';

type RecordedCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
};

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createMockFetch(
  handler: (call: RecordedCall) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawHeaders = init?.headers ?? {};
    const headers: Record<string, string> =
      rawHeaders instanceof Headers
        ? Object.fromEntries(rawHeaders.entries())
        : Array.isArray(rawHeaders)
          ? Object.fromEntries(rawHeaders)
          : { ...(rawHeaders as Record<string, string>) };
    const body =
      typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    const call: RecordedCall = { url, method, headers, body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const TEST_ENV = {
  EVOLUTION_API_URL: 'http://snouhy-evolution:8080',
  EVOLUTION_API_KEY: 'evo-super-secret-api-key-1234567890',
  WHATSAPP_CREDENTIALS_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef',
  PUBLIC_API_URL: 'https://api.snouhy.example',
};

describe('WhatsApp Web (Evolution API) integration', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const [k, v] of Object.entries(TEST_ENV)) {
      savedEnv[k] = process.env[k];
      process.env[k] = v;
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('config validation and AES-256-GCM encryption', () => {
    it('validates required env vars and rejects short credentials keys', () => {
      const cfg = getEvolutionConfig(TEST_ENV);
      expect(cfg.apiUrl).toBe('http://snouhy-evolution:8080');
      expect(cfg.publicApiUrl).toBe('https://api.snouhy.example');

      expect(() =>
        getEvolutionConfig({ ...TEST_ENV, WHATSAPP_CREDENTIALS_KEY: 'too-short' }),
      ).toThrow(/at least 32 characters/);
      expect(() =>
        getEvolutionConfig({ ...TEST_ENV, EVOLUTION_API_URL: 'ftp://invalid' }),
      ).toThrow(/http or https/);
      expect(() =>
        getEvolutionConfig({ ...TEST_ENV, EVOLUTION_API_KEY: '' }),
      ).toThrow(/EVOLUTION_API_KEY/);
      expect(() =>
        getEvolutionConfig({ ...TEST_ENV, PUBLIC_API_URL: '' }),
      ).toThrow(/PUBLIC_API_URL/);
    });

    it('round-trips AES-256-GCM encrypted secrets and rejects tampering or wrong keys', () => {
      const secret = 'instance-token-sensitive-998877';
      const encA = encryptWhatsappSecret(secret, TEST_ENV);
      const encB = encryptWhatsappSecret(secret, TEST_ENV);
      expect(encA).not.toBe(encB);
      expect(encA).not.toContain(secret);
      expect(decryptWhatsappSecret(encA, TEST_ENV)).toBe(secret);
      expect(decryptWhatsappSecret(encB, TEST_ENV)).toBe(secret);

      const tampered = `${encA.slice(0, -2)}AA`;
      expect(() => decryptWhatsappSecret(tampered, TEST_ENV)).toThrow(/could not be decrypted/);
      expect(() =>
        decryptWhatsappSecret(encA, {
          ...TEST_ENV,
          WHATSAPP_CREDENTIALS_KEY: 'fedcba9876543210fedcba9876543210fedcba9876543210',
        }),
      ).toThrow(/could not be decrypted/);
    });
  });

  describe('EvolutionClient (mocked fetch)', () => {
    it('calls exact CRMWhatsapp endpoints with apikey header and expected payload shapes', async () => {
      const { fetchImpl, calls } = createMockFetch((call) => {
        if (call.url.endsWith('/instance/create')) {
          return makeJsonResponse(201, {
            instance: {
              instanceName: 'snouhy_test',
              instanceId: 'evo-id-1',
              integration: 'WHATSAPP-BAILEYS',
              status: 'close',
            },
            hash: 'INST-HASH-TOKEN',
          });
        }
        if (call.url.includes('/webhook/set/snouhy_test')) {
          return makeJsonResponse(201, { enabled: true });
        }
        if (call.url.includes('/instance/connect/snouhy_test')) {
          return makeJsonResponse(200, {
            base64: 'data:image/png;base64,QUJD',
            code: '2@qrdata',
            pairingCode: 'ABCD-1234',
            count: 1,
          });
        }
        if (call.url.endsWith('/instance/connectionState/snouhy_test')) {
          return makeJsonResponse(200, {
            instance: { instanceName: 'snouhy_test', state: 'open' },
          });
        }
        if (call.url.endsWith('/message/sendText/snouhy_test')) {
          return makeJsonResponse(201, {
            key: { remoteJid: '201001234567@s.whatsapp.net', fromMe: true, id: 'WA-TEXT-1' },
            status: 'PENDING',
          });
        }
        if (call.url.endsWith('/message/sendMedia/snouhy_test')) {
          return makeJsonResponse(201, {
            key: { remoteJid: '201001234567@s.whatsapp.net', fromMe: true, id: 'WA-MEDIA-1' },
            status: 'PENDING',
          });
        }
        if (call.url.endsWith('/instance/logout/snouhy_test')) {
          return makeJsonResponse(200, { status: 'SUCCESS', error: false });
        }
        if (call.url.endsWith('/instance/delete/snouhy_test')) {
          return makeJsonResponse(200, { status: 'SUCCESS', error: false });
        }
        return makeJsonResponse(404, { message: 'Not found' });
      });

      const client = new EvolutionClient({
        baseUrl: TEST_ENV.EVOLUTION_API_URL,
        apiKey: TEST_ENV.EVOLUTION_API_KEY,
        fetchImpl,
      });

      const created = await client.createInstance({ instanceName: 'snouhy_test', token: 'tok-1' });
      expect(created.hash).toBe('INST-HASH-TOKEN');
      expect(calls[0]).toMatchObject({
        method: 'POST',
        url: 'http://snouhy-evolution:8080/instance/create',
        headers: { apikey: TEST_ENV.EVOLUTION_API_KEY },
        body: { instanceName: 'snouhy_test', integration: 'WHATSAPP-BAILEYS', qrcode: false, token: 'tok-1' },
      });

      await client.setInstanceWebhook('snouhy_test', {
        connectionId: 'conn-123',
        publicApiUrl: TEST_ENV.PUBLIC_API_URL,
        webhookSecret: 'wh-secret-xyz',
        instanceToken: 'INST-HASH-TOKEN',
      });
      expect(calls[1]).toMatchObject({
        method: 'POST',
        url: 'http://snouhy-evolution:8080/webhook/set/snouhy_test',
        headers: { apikey: 'INST-HASH-TOKEN' },
        body: {
          webhook: {
            enabled: true,
            url: 'https://api.snouhy.example/api/v1/contact-center/connections/conn-123/events',
            headers: { [WHATSAPP_WEBHOOK_SECRET_HEADER]: 'wh-secret-xyz' },
            byEvents: false,
            base64: false,
            events: ['QRCODE_UPDATED', 'MESSAGES_UPSERT', 'MESSAGES_UPDATE', 'CONNECTION_UPDATE'],
          },
        },
      });

      const qr = await client.connectInstance('snouhy_test', {
        number: '201001234567',
        instanceToken: 'INST-HASH-TOKEN',
      });
      expect(qr).toMatchObject({
        base64: 'data:image/png;base64,QUJD',
        code: '2@qrdata',
        pairingCode: 'ABCD-1234',
      });
      expect(calls[2].url).toBe('http://snouhy-evolution:8080/instance/connect/snouhy_test?number=201001234567');

      const state = await client.getConnectionState('snouhy_test', 'INST-HASH-TOKEN');
      expect(state.instance.state).toBe('open');

      const textMsg = await client.sendTextMessage(
        'snouhy_test',
        { number: '201001234567', text: 'Hello customer' },
        'INST-HASH-TOKEN',
      );
      expect(textMsg.key.id).toBe('WA-TEXT-1');
      expect(calls[4].body).toEqual({ number: '201001234567', text: 'Hello customer' });

      const mediaMsg = await client.sendMediaMessage(
        'snouhy_test',
        {
          number: '201001234567',
          mediatype: 'image',
          media: 'https://cdn.example/photo.png',
          caption: 'Brochure',
        },
        'INST-HASH-TOKEN',
      );
      expect(mediaMsg.key.id).toBe('WA-MEDIA-1');
      expect(calls[5].body).toEqual({
        number: '201001234567',
        mediatype: 'image',
        media: 'https://cdn.example/photo.png',
        caption: 'Brochure',
      });

      await client.logoutInstance('snouhy_test', 'INST-HASH-TOKEN');
      await client.deleteInstance('snouhy_test');
      expect(calls[6]).toMatchObject({ method: 'DELETE', url: 'http://snouhy-evolution:8080/instance/logout/snouhy_test' });
      expect(calls[7]).toMatchObject({ method: 'DELETE', url: 'http://snouhy-evolution:8080/instance/delete/snouhy_test' });
    });

    it('maps HTTP errors and timeouts to typed AppErrors without leaking API keys', async () => {
      const authFail = new EvolutionClient({
        baseUrl: TEST_ENV.EVOLUTION_API_URL,
        apiKey: TEST_ENV.EVOLUTION_API_KEY,
        fetchImpl: createMockFetch(() =>
          makeJsonResponse(401, { message: `Invalid key ${TEST_ENV.EVOLUTION_API_KEY}` }),
        ).fetchImpl,
      });
      await expectAppError(() => authFail.getConnectionState('x'), 'EVOLUTION_AUTH_FAILED', 502);

      const notFoundClient = new EvolutionClient({
        baseUrl: TEST_ENV.EVOLUTION_API_URL,
        apiKey: TEST_ENV.EVOLUTION_API_KEY,
        fetchImpl: createMockFetch(() => makeJsonResponse(404, { message: 'Instance not found' })).fetchImpl,
      });
      await expectAppError(() => notFoundClient.getConnectionState('missing'), 'EVOLUTION_INSTANCE_NOT_FOUND', 404);

      const timeoutClient = new EvolutionClient({
        baseUrl: TEST_ENV.EVOLUTION_API_URL,
        apiKey: TEST_ENV.EVOLUTION_API_KEY,
        fetchImpl: (async () => {
          const err = new Error('The operation timed out');
          err.name = 'TimeoutError';
          throw err;
        }) as typeof fetch,
      });
      await expectAppError(() => timeoutClient.getConnectionState('slow'), 'EVOLUTION_TIMEOUT', 504);

      const badReqClient = new EvolutionClient({
        baseUrl: TEST_ENV.EVOLUTION_API_URL,
        apiKey: TEST_ENV.EVOLUTION_API_KEY,
        fetchImpl: createMockFetch(() =>
          makeJsonResponse(400, { message: `Failed with ${TEST_ENV.EVOLUTION_API_KEY}` }),
        ).fetchImpl,
      });
      try {
        await badReqClient.createInstance({ instanceName: 'bad' });
        fail('Expected error');
      } catch (err) {
        expect((err as Error).message).not.toContain(TEST_ENV.EVOLUTION_API_KEY);
      }
    });
  });

  describe('ContactCenter WHATSAPP_WEB provider, webhooks, idempotency, and outbound', () => {
    async function whatsappFixture() {
      const fx = await fullApp();
      const actor = actorOf(fx.app, fx.user, fx.workspace.id);
      const cc = fx.app.commercialPack.contactCenter;

      let webhookSecretCaptured = '';
      let evoState: 'connecting' | 'open' | 'close' = 'connecting';
      let failNextSend = false;
      let onBeforeSendResolve:
        | ((call: RecordedCall, externalId: string) => Promise<void> | void)
        | null = null;
      const sentPayloads: Array<{ url: string; body: unknown }> = [];

      const { fetchImpl } = createMockFetch(async (call) => {
        if (call.url.endsWith('/instance/create')) {
          const body = call.body as { instanceName: string; token?: string };
          return makeJsonResponse(201, {
            instance: {
              instanceName: body.instanceName,
              instanceId: 'evo-inst-001',
              integration: 'WHATSAPP-BAILEYS',
              status: 'close',
            },
            hash: body.token ?? 'EVO-GEN-TOKEN',
          });
        }
        if (call.url.includes('/webhook/set/')) {
          const body = call.body as { webhook: { headers: Record<string, string> } };
          webhookSecretCaptured = body.webhook.headers[WHATSAPP_WEBHOOK_SECRET_HEADER];
          return makeJsonResponse(201, { enabled: true });
        }
        if (call.url.includes('/instance/connect/')) {
          return makeJsonResponse(200, {
            base64: 'data:image/png;base64,UVJDT0RF',
            code: '2@qr-payload',
            pairingCode: 'PAIR-9988',
            count: 1,
          });
        }
        if (call.url.includes('/instance/connectionState/')) {
          return makeJsonResponse(200, {
            instance: { instanceName: 'inst', state: evoState },
          });
        }
        if (call.url.includes('/instance/logout/')) {
          evoState = 'close';
          return makeJsonResponse(200, { status: 'SUCCESS', error: false });
        }
        if (call.url.includes('/instance/delete/')) {
          return makeJsonResponse(200, { status: 'SUCCESS', error: false });
        }
        if (call.url.includes('/message/sendText/') || call.url.includes('/message/sendMedia/')) {
          if (failNextSend) {
            failNextSend = false;
            return makeJsonResponse(503, { message: 'Temporary Evolution failure' });
          }
          sentPayloads.push({ url: call.url, body: call.body });
          const externalId = `WA_OUT_${sentPayloads.length}`;
          if (onBeforeSendResolve) {
            const hook = onBeforeSendResolve;
            onBeforeSendResolve = null;
            await hook(call, externalId);
          }
          return makeJsonResponse(201, {
            key: {
              remoteJid: '201001234567@s.whatsapp.net',
              fromMe: true,
              id: externalId,
            },
            status: 'PENDING',
          });
        }
        return makeJsonResponse(404, { message: 'Unknown route' });
      });

      cc.setEvolutionClientFactory(
        () =>
          new EvolutionClient({
            baseUrl: TEST_ENV.EVOLUTION_API_URL,
            apiKey: TEST_ENV.EVOLUTION_API_KEY,
            fetchImpl,
          }),
      );

      const channel = cc.createChannel(actor, {
        name: 'WhatsApp Support',
        type: 'WHATSAPP',
      });
      const connection = await cc.createConnectionAsync(actor, {
        channelId: channel.id,
        providerKey: WHATSAPP_WEB_PROVIDER_KEY,
        instanceName: 'support',
      });

      return {
        ...fx,
        actor,
        cc,
        channel,
        connection,
        getWebhookSecret: () => webhookSecretCaptured,
        setEvoState: (next: 'connecting' | 'open' | 'close') => {
          evoState = next;
        },
        setFailNextSend: (v: boolean) => {
          failNextSend = v;
        },
        setOnBeforeSendResolve: (
          fn: ((call: RecordedCall, externalId: string) => Promise<void> | void) | null,
        ) => {
          onBeforeSendResolve = fn;
        },
        sentPayloads,
      };
    }

    it('provisions Evolution instance, encrypts secrets without leaking them, fetches QR, refreshes status, and disconnects', async () => {
      const f = await whatsappFixture();
      expect(f.connection.status).toBe('PENDING_QR');
      expect(f.connection.evolutionInstanceName).toMatch(/^support_/);
      expect((f.connection as Record<string, unknown>).encryptedToken).toBeUndefined();
      expect((f.connection as Record<string, unknown>).encryptedWebhookSecret).toBeUndefined();

      const stored = f.app.store.state.channelConnections.find((x) => x.id === f.connection.id)!;
      expect(stored.encryptedToken).toMatch(/^enc:v1\./);
      expect(stored.encryptedWebhookSecret).toMatch(/^enc:v1\./);
      expect(decryptWhatsappSecret(stored.encryptedWebhookSecret)).toBe(f.getWebhookSecret());
      expect(JSON.stringify(f.app.store.state.auditLogs)).not.toContain(f.getWebhookSecret());

      const qr = await f.cc.getWhatsappConnectionQr(f.actor, f.connection.id, { phoneNumber: '+20 100 123 4567' });
      expect(qr.status).toBe('PENDING_QR');
      expect(qr.qrCodeBase64).toBe('data:image/png;base64,UVJDT0RF');
      expect(qr.pairingCode).toBe('PAIR-9988');

      // Cross-workspace isolation & permission enforcement
      const tenant = await otherTenant(f.app);
      const otherActor = actorOf(f.app, tenant.user, tenant.workspace.id);
      await expectAppError(
        () => f.cc.getWhatsappConnectionQr(otherActor, f.connection.id),
        'CHANNEL_CONNECTION_NOT_FOUND',
        404,
      );
      const reader = await addMember(f.app, f.user, f.workspace.id, 'cc-reader', [
        ['conversation.read', 'WORKSPACE'],
      ]);
      await expectAppError(
        () => f.cc.disconnectConnection(actorOf(f.app, reader.user, f.workspace.id), f.connection.id),
        'PERMISSION_DENIED',
        403,
      );

      f.setEvoState('open');
      const activeStatus = await f.cc.refreshConnectionStatus(f.actor, f.connection.id);
      expect(activeStatus.status).toBe('ACTIVE');
      expect(activeStatus.qrCodeBase64).toBeNull();

      const disconnected = await f.cc.disconnectConnection(f.actor, f.connection.id);
      expect(disconnected.status).toBe('DISCONNECTED');
    });

    it('authenticates webhooks with constant-time header secret check only and rejects invalid or missing headers', async () => {
      const f = await whatsappFixture();
      const payload = JSON.stringify({
        event: 'qrcode.updated',
        instance: f.connection.evolutionInstanceName,
        data: {
          qrcode: {
            base64: 'data:image/png;base64,TkVXUVI=',
            code: '2@newqr',
            pairingCode: '1111-2222',
          },
        },
      });

      // Missing secret header -> 401
      await expectAppError(
        () => f.cc.inbound(f.connection.id, {}, payload),
        'CHANNEL_PROVIDER_VERIFICATION_FAILED',
        401,
      );
      // Wrong secret header -> 401
      await expectAppError(
        () =>
          f.cc.inbound(
            f.connection.id,
            { [WHATSAPP_WEBHOOK_SECRET_HEADER]: 'wrong-secret' },
            payload,
          ),
        'CHANNEL_PROVIDER_VERIFICATION_FAILED',
        401,
      );
      // Mismatched instance name -> 401
      await expectAppError(
        () =>
          f.cc.inbound(
            f.connection.id,
            { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
            JSON.stringify({ event: 'qrcode.updated', instance: 'other-instance', data: {} }),
          ),
        'CHANNEL_PROVIDER_VERIFICATION_FAILED',
        401,
      );

      // Valid header secret -> accepted with small acknowledgement only
      const qrResult = await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        payload,
      );
      expect(qrResult).toEqual({ handled: true, event: 'QRCODE_UPDATED' });

      // Valid header secret (case-insensitive) -> accepted for CONNECTION_UPDATE -> ACTIVE
      const openPayload = JSON.stringify({
        event: 'connection.update',
        instance: f.connection.evolutionInstanceName,
        data: {
          state: 'open',
          wuid: '201009998888@s.whatsapp.net',
          profileName: 'Snouhy Support',
        },
      });
      const openResult = await f.cc.inbound(
        f.connection.id,
        { 'X-Whatsapp-Webhook-Secret': f.getWebhookSecret() },
        openPayload,
      );
      expect(openResult).toEqual({ handled: true, event: 'CONNECTION_UPDATE' });
      const stored = f.app.store.state.channelConnections.find((x) => x.id === f.connection.id)!;
      expect(stored.status).toBe('ACTIVE');
      expect(stored.qrCodeBase64).toBeNull();
      expect(stored.phoneNumber).toBe('201009998888');
      expect(stored.profileName).toBe('Snouhy Support');
    });

    it('handles inbound MESSAGES_UPSERT idempotently, creates contact/conversation, sends outbound via Evolution, ignores CRM fromMe echo, records phone fromMe, and applies MESSAGES_UPDATE', async () => {
      const f = await whatsappFixture();
      const agent = await addMember(f.app, f.user, f.workspace.id, 'wa-agent', [
        ['conversation.read', 'WORKSPACE'],
        ['conversation.respond', 'WORKSPACE'],
        ['conversation.assign', 'WORKSPACE'],
      ]);
      const agentActor = actorOf(f.app, agent.user, f.workspace.id);
      const queue = f.cc.createQueue(f.actor, {
        name: 'WhatsApp Queue',
        channelId: f.channel.id,
        routingMode: 'ROUND_ROBIN',
      });
      f.cc.addQueueMember(f.actor, queue.id, { userId: agent.user.id });

      // Activate connection via CONNECTION_UPDATE webhook
      await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'connection.update',
          instance: f.connection.evolutionInstanceName,
          data: { state: 'open' },
        }),
      );

      // Inbound customer message via MESSAGES_UPSERT
      const inboundBody = JSON.stringify({
        event: 'messages.upsert',
        instance: f.connection.evolutionInstanceName,
        data: {
          key: {
            remoteJid: '201001234567@s.whatsapp.net',
            fromMe: false,
            id: 'WA_IN_001',
          },
          pushName: 'Nadia Karim',
          message: { conversation: 'Hello, I need pricing info' },
          messageTimestamp: 1765632000,
        },
      });
      const first = (await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        inboundBody,
      )) as Record<string, unknown>;
      expect(first).toEqual({ handled: true, event: 'MESSAGES_UPSERT', duplicate: false });
      expect(first.message).toBeUndefined();
      expect(first.conversation).toBeUndefined();
      expect(first.identity).toBeUndefined();

      const conversations = f.cc.list(agentActor);
      expect(conversations).toHaveLength(1);
      const conv = conversations[0]!;
      expect(conv.currentAssigneeUserId).toBe(agent.user.id);
      expect(conv.primaryContactId).toBeTruthy();
      expect(conv.lastMessagePreview).toBe('Hello, I need pricing info');
      expect(conv.customerAddress).toBe('+201001234567');
      expect(conv.customerLabel).toBe('Nadia Karim');

      // Contact was created by phone in the same workspace
      const contact = f.app.store.state.crmContacts.find((c) => c.id === conv.primaryContactId)!;
      expect(contact.workspaceId).toBe(f.workspace.id);
      expect(contact.firstName).toBe('Nadia');
      expect(contact.lastName).toBe('Karim');

      // Idempotency: replaying the same MESSAGES_UPSERT does not duplicate and does not echo message
      const replay = (await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        inboundBody,
      )) as Record<string, unknown>;
      expect(replay).toEqual({ handled: true, event: 'MESSAGES_UPSERT', duplicate: true });
      expect(replay.message).toBeUndefined();
      expect(f.app.store.state.conversationMessages).toHaveLength(1);

      // Agent replies -> sent through Evolution
      const outbound = await f.cc.respond(agentActor, conv.id, {
        text: 'Sure, sending our catalog!',
        clientMessageId: 'crm-reply-1',
      });
      expect(outbound.externalMessageId).toBe('WA_OUT_1');
      expect(outbound.deliveryStatus).toBe('SENT');
      expect(f.sentPayloads).toHaveLength(1);
      expect(f.sentPayloads[0].body).toEqual({
        number: '201001234567',
        text: 'Sure, sending our catalog!',
      });

      // Evolution echoes back fromMe: true for the CRM-created message -> MUST be ignored without echoing message
      const crmEcho = (await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'messages.upsert',
          instance: f.connection.evolutionInstanceName,
          data: {
            key: {
              remoteJid: '201001234567@s.whatsapp.net',
              fromMe: true,
              id: 'WA_OUT_1',
            },
            message: { conversation: 'Sure, sending our catalog!' },
          },
        }),
      )) as Record<string, unknown>;
      expect(crmEcho).toEqual({ handled: true, event: 'MESSAGES_UPSERT', duplicate: true, ignored: true });
      expect(crmEcho.message).toBeUndefined();
      expect(f.app.store.state.conversationMessages).toHaveLength(2);

      // Message sent directly from WhatsApp phone (fromMe: true, NOT created by CRM) -> recorded!
      const phoneSent = (await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'messages.upsert',
          instance: f.connection.evolutionInstanceName,
          data: {
            key: {
              remoteJid: '201001234567@s.whatsapp.net',
              fromMe: true,
              id: 'WA_PHONE_DIRECT_99',
            },
            message: { extendedTextMessage: { text: 'Sent from my mobile phone' } },
          },
        }),
      )) as Record<string, unknown>;
      expect(phoneSent).toEqual({ handled: true, event: 'MESSAGES_UPSERT', duplicate: false });
      expect(phoneSent.message).toBeUndefined();
      expect(f.app.store.state.conversationMessages).toHaveLength(3);
      const phoneMessage = f.app.store.state.conversationMessages.find(
        (m) => m.externalMessageId === 'WA_PHONE_DIRECT_99',
      )!;
      expect(phoneMessage.direction).toBe('OUTBOUND');
      expect(phoneMessage.senderType).toBe('PROVIDER');
      expect(phoneMessage.body).toBe('Sent from my mobile phone');

      // Delivery / Read status via MESSAGES_UPDATE (and non-regression) without echoing message
      const deliveredAck = (await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'messages.update',
          instance: f.connection.evolutionInstanceName,
          data: { keyId: 'WA_OUT_1', status: 'DELIVERY_ACK' },
        }),
      )) as Record<string, unknown>;
      expect(deliveredAck).toEqual({ handled: true, event: 'MESSAGES_UPDATE' });
      expect(deliveredAck.message).toBeUndefined();
      expect(outbound.deliveryStatus).toBe('DELIVERED');

      await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'messages.update',
          instance: f.connection.evolutionInstanceName,
          data: { keyId: 'WA_OUT_1', status: 'READ' },
        }),
      );
      expect(outbound.deliveryStatus).toBe('READ');

      // Out-of-order DELIVERY_ACK after READ must not regress status
      const regressedAck = (await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'messages.update',
          instance: f.connection.evolutionInstanceName,
          data: { keyId: 'WA_OUT_1', status: 3 },
        }),
      )) as Record<string, unknown>;
      expect(regressedAck).toEqual({ handled: true, event: 'MESSAGES_UPDATE', ignored: true });
      expect(outbound.deliveryStatus).toBe('READ');

      // Transient outbound failure queues CHANNEL_SEND job and succeeds on retry
      f.setFailNextSend(true);
      const queuedMsg = await f.cc.respond(agentActor, conv.id, {
        text: 'Will retry via job worker',
        clientMessageId: 'crm-reply-retry',
      });
      expect(queuedMsg.deliveryStatus).toBe('QUEUED');
      const retryJob = f.app.store.state.backgroundJobs.find(
        (j) => j.type === 'CHANNEL_SEND' && j.payload.messageId === queuedMsg.id,
      )!;
      expect(retryJob).toBeTruthy();
      const jobRun = await f.app.commercialPack.jobs.runDue(new Date(retryJob.runAt.getTime() + 10));
      expect(jobRun.results[0].status).toBe('SUCCEEDED');
      expect(queuedMsg.deliveryStatus).toBe('SENT');
      expect(queuedMsg.externalMessageId).toBe('WA_OUT_2');
    });

    it('matches fromMe webhook arriving before sendText resolves without creating duplicate outbound messages', async () => {
      const f = await whatsappFixture();
      const agent = await addMember(f.app, f.user, f.workspace.id, 'wa-race-agent', [
        ['conversation.read', 'WORKSPACE'],
        ['conversation.respond', 'WORKSPACE'],
        ['conversation.assign', 'WORKSPACE'],
      ]);
      const agentActor = actorOf(f.app, agent.user, f.workspace.id);
      const queue = f.cc.createQueue(f.actor, {
        name: 'Race Queue',
        channelId: f.channel.id,
        routingMode: 'ROUND_ROBIN',
      });
      f.cc.addQueueMember(f.actor, queue.id, { userId: agent.user.id });

      await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'connection.update',
          instance: f.connection.evolutionInstanceName,
          data: { state: 'open' },
        }),
      );

      await f.cc.inbound(
        f.connection.id,
        { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
        JSON.stringify({
          event: 'messages.upsert',
          instance: f.connection.evolutionInstanceName,
          data: {
            key: {
              remoteJid: '201001234567@s.whatsapp.net',
              fromMe: false,
              id: 'WA_RACE_IN_1',
            },
            pushName: 'Tariq Hassan',
            message: { conversation: 'Can you confirm my order?' },
          },
        }),
      );

      const conv = f.cc.list(agentActor)[0]!;
      let raceWebhookAck: unknown = null;

      // Deliver fromMe MESSAGES_UPSERT and even DELIVERY_ACK BEFORE sendText resolves!
      f.setOnBeforeSendResolve(async (_call, externalId) => {
        raceWebhookAck = await f.cc.inbound(
          f.connection.id,
          { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
          JSON.stringify({
            event: 'messages.upsert',
            instance: f.connection.evolutionInstanceName,
            data: {
              key: {
                remoteJid: '201001234567@s.whatsapp.net',
                fromMe: true,
                id: externalId,
              },
              message: { conversation: 'Your order is confirmed!' },
            },
          }),
        );
        await f.cc.inbound(
          f.connection.id,
          { [WHATSAPP_WEBHOOK_SECRET_HEADER]: f.getWebhookSecret() },
          JSON.stringify({
            event: 'messages.update',
            instance: f.connection.evolutionInstanceName,
            data: { keyId: externalId, status: 'DELIVERY_ACK' },
          }),
        );
      });

      const outbound = await f.cc.respond(agentActor, conv.id, {
        text: 'Your order is confirmed!',
        clientMessageId: 'crm-race-reply-1',
      });

      expect(raceWebhookAck).toEqual({
        handled: true,
        event: 'MESSAGES_UPSERT',
        duplicate: true,
        ignored: true,
      });

      const outboundMessages = f.app.store.state.conversationMessages.filter(
        (m) => m.conversationId === conv.id && m.direction === 'OUTBOUND',
      );
      expect(outboundMessages).toHaveLength(1);
      expect(outboundMessages[0]!.id).toBe(outbound.id);
      expect(outboundMessages[0]!.senderType).toBe('USER');
      expect(outboundMessages[0]!.senderUserId).toBe(agent.user.id);
      expect(outboundMessages[0]!.clientMessageId).toBe('crm-race-reply-1');
      expect(outboundMessages[0]!.externalMessageId).toBe('WA_OUT_1');
      // DELIVERY_ACK received during the race must not be downgraded back to SENT
      expect(outboundMessages[0]!.deliveryStatus).toBe('DELIVERED');
    });
  });
});
