import { createHmac } from 'crypto';
import { EventEmitter } from 'node:events';
import * as https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { createSafeWebhookTransport, resolveSafeTarget, type DnsLookupFn } from '@/src/server/intelligence';
import { resetRateLimits } from '@/src/server/rate-limit';
import { actorOf, addMember, expectAppError, fullApp, otherTenant } from './support/domain';

describe('Webhooks & Integrations backend', () => {
  beforeEach(() => {
    resetRateLimits();
  });

  describe('SSRF protection on outgoing webhooks', () => {
    const unsafeUrls = [
      'http://example.com/hook',
      'ftp://example.com/hook',
      'https://localhost/hook',
      'https://sub.localhost/hook',
      'https://127.0.0.1/hook',
      'https://127.255.0.1/hook',
      'https://[::1]/hook',
      'https://10.0.0.5/hook',
      'https://192.168.1.20/hook',
      'https://172.16.0.1/hook',
      'https://172.31.255.254/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://0.0.0.0/hook',
      'https://api.internal/hook',
      'https://db.local/hook',
      'https://[fe80::1]/hook',
      'https://[fd12:3456::1]/hook',
      'https://[0:0:0:0:0:0:0:1]/hook',
      'https://[::]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:10.0.0.1]/hook',
      'https://100.64.0.1/hook',
      'https://224.0.0.1/hook',
      'https://[ff02::1]/hook',
      'https://postgres/hook',
      'https://snouhy-evolution/hook',
      'https://redis:6379/hook',
      'https://postgres./hook',
      'https://user:pass@hooks.example.com/hook',
      'not-a-url',
    ];

    it.each(unsafeUrls)('rejects unsafe target URL on create: %s', async (badUrl) => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      expect(() =>
        f.app.intelligence.webhooks.createOutgoing(actor, {
          name: 'Unsafe hook',
          targetUrl: badUrl,
          eventTypes: ['CRM.LEAD.CREATED'],
        }),
      ).toThrow(/invalid|HTTPS|prohibited|credentials/i);
    });

    it('rejects SSRF URLs when updating an existing outgoing webhook', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      const created = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Safe hook',
        targetUrl: 'https://hooks.example.com/crm',
        eventTypes: ['CRM.LEAD.CREATED'],
      });
      await expectAppError(
        () => f.app.intelligence.webhooks.updateOutgoing(actor, created.webhook.id, { targetUrl: 'https://169.254.169.254/latest' }),
        'WEBHOOK_TARGET_FORBIDDEN',
        400,
      );
      await expectAppError(
        () => f.app.intelligence.webhooks.updateOutgoing(actor, created.webhook.id, { targetUrl: 'http://hooks.example.com/crm' }),
        'WEBHOOK_TARGET_INVALID',
        400,
      );
      await expectAppError(
        () => f.app.intelligence.webhooks.updateOutgoing(actor, created.webhook.id, { targetUrl: 'https://snouhy-evolution/hook' }),
        'WEBHOOK_TARGET_FORBIDDEN',
        400,
      );
    });

    const blockedDnsResolutions: Array<[string, Array<{ address: string; family: 4 | 6 }>]> = [
      ['10.x RFC1918 private', [{ address: '10.0.0.5', family: 4 }]],
      ['172.16.x RFC1918 private', [{ address: '172.16.10.2', family: 4 }]],
      ['192.168.x RFC1918 private', [{ address: '192.168.1.10', family: 4 }]],
      ['127.x loopback', [{ address: '127.0.0.1', family: 4 }]],
      ['169.254.x link-local / cloud metadata', [{ address: '169.254.169.254', family: 4 }]],
      ['100.64.x CGNAT', [{ address: '100.64.1.25', family: 4 }]],
      ['224.x multicast', [{ address: '224.0.0.1', family: 4 }]],
      ['0.0.0.0 unspecified', [{ address: '0.0.0.0', family: 4 }]],
      ['::1 IPv6 loopback', [{ address: '::1', family: 6 }]],
      [':: IPv6 unspecified', [{ address: '::', family: 6 }]],
      ['fe80:: IPv6 link-local', [{ address: 'fe80::1', family: 6 }]],
      ['fc00::/fd00:: IPv6 unique-local', [{ address: 'fd12:3456:789a::1', family: 6 }]],
      ['ff02:: IPv6 multicast', [{ address: 'ff02::1', family: 6 }]],
      ['::ffff:10.0.0.1 IPv4-mapped private', [{ address: '::ffff:10.0.0.1', family: 6 }]],
      [
        'mixed public + private (ANY address private rejects)',
        [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.9', family: 4 },
        ],
      ],
    ];

    it.each(blockedDnsResolutions)(
      'blocks SSRF via DNS at dispatch time when host resolves to %s',
      async (_label, addresses) => {
        const f = await fullApp();
        const actor = actorOf(f.app, f.user, f.workspace.id);
        let transportCalled = false;
        const mockLookup: DnsLookupFn = async () => addresses;

        f.app.intelligence.webhooks.setDnsLookup(mockLookup);
        f.app.intelligence.webhooks.setTransport(async () => {
          transportCalled = true;
          return { status: 200, body: 'ok' };
        });

        await expectAppError(
          resolveSafeTarget('https://rebind.example.com/hook', mockLookup),
          'WEBHOOK_TARGET_FORBIDDEN',
          400,
        );

        const created = f.app.intelligence.webhooks.createOutgoing(actor, {
          name: 'DNS SSRF hook',
          targetUrl: 'https://rebind.example.com/hook',
          eventTypes: ['CRM.LEAD.CREATED'],
        });

        // Direct test dispatch refuses before invoking transport
        await expectAppError(
          f.app.intelligence.webhooks.sendTestEvent(actor, created.webhook.id),
          'WEBHOOK_TARGET_FORBIDDEN',
          400,
        );
        expect(transportCalled).toBe(false);

        // Queued worker dispatch marks DEAD_LETTER without invoking transport
        f.app.crm.bootstrapDefaults(f.workspace.id);
        f.app.crm.createLead(f.user, f.workspace.id, { title: 'Blocked SSRF Lead' });
        f.app.intelligence.webhooks.ingestPendingOutboxEvents();
        const tick = await f.app.intelligence.webhooks.tickDeliveries();
        expect(tick.deadLetter).toBeGreaterThanOrEqual(1);
        expect(transportCalled).toBe(false);
        const leadDelivery = f.app.intelligence.webhooks
          .listDeliveries(actor, { subscriptionId: created.webhook.id })
          .find((d) => d.eventType === 'CRM.LEAD.CREATED')!;
        expect(leadDelivery.status).toBe('DEAD_LETTER');
        expect(leadDelivery.lastError).toMatch(/prohibited/i);
      },
    );

    it('pins the vetted IP on dispatch to prevent DNS rebinding and rejects 3xx redirects', async () => {
      let lookupCalls = 0;
      // First lookup returns a public IP; a hypothetical second lookup would return 127.0.0.1 (rebinding).
      const rebindingLookup: DnsLookupFn = async () => {
        lookupCalls += 1;
        if (lookupCalls === 1) return [{ address: '93.184.216.34', family: 4 }];
        return [{ address: '127.0.0.1', family: 4 }];
      };

      let capturedOptions: https.RequestOptions | undefined;
      let nextStatusCode = 200;
      const mockHttpsRequest = ((
        options: https.RequestOptions,
        cb?: (res: IncomingMessage) => void,
      ) => {
        capturedOptions = options;
        const req = new EventEmitter() as ClientRequest;
        req.end = (() => {
          const res = new EventEmitter() as IncomingMessage;
          res.statusCode = nextStatusCode;
          res.resume = (() => res) as IncomingMessage['resume'];
          queueMicrotask(() => {
            cb?.(res);
            if (nextStatusCode < 300 || nextStatusCode >= 400) {
              res.emit('data', Buffer.from('{"received":true}'));
              res.emit('end');
            }
          });
          return req;
        }) as ClientRequest['end'];
        return req;
      }) as unknown as typeof https.request;

      const transport = createSafeWebhookTransport(rebindingLookup, mockHttpsRequest);
      const res = await transport('https://hooks.example.com/v1/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"ok":true}',
      });

      expect(res.status).toBe(200);
      expect(res.body).toBe('{"received":true}');
      expect(lookupCalls).toBe(1);
      expect(capturedOptions?.servername).toBe('hooks.example.com');
      expect((capturedOptions?.headers as Record<string, unknown>)?.host).toBe('hooks.example.com');
      expect(typeof capturedOptions?.lookup).toBe('function');

      // Invoking the pinned lookup passed to https.request must return ONLY the vetted IP without calling DNS again
      const pinnedSingle = await new Promise<{ addr: string; fam: number }>((resolve, reject) => {
        (capturedOptions!.lookup as Function)(
          'hooks.example.com',
          {},
          (err: Error | null, addr: string, fam: number) => (err ? reject(err) : resolve({ addr, fam })),
        );
      });
      expect(pinnedSingle).toEqual({ addr: '93.184.216.34', fam: 4 });
      const pinnedAll = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
        (capturedOptions!.lookup as Function)(
          'hooks.example.com',
          { all: true },
          (err: Error | null, list: Array<{ address: string; family: number }>) => (err ? reject(err) : resolve(list)),
        );
      });
      expect(pinnedAll).toEqual([{ address: '93.184.216.34', family: 4 }]);
      expect(lookupCalls).toBe(1);

      // 3xx redirects must be rejected (equivalent to redirect: 'error')
      lookupCalls = 0;
      nextStatusCode = 302;
      await expectAppError(
        transport('https://hooks.example.com/v1/events', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"ok":true}',
        }),
        'WEBHOOK_REDIRECT_FORBIDDEN',
        400,
      );
    });
  });

  describe('Outgoing webhook dispatcher worker tick, retries, dead-letter, replay, leases & pause', () => {
    it('dispatches event -> queued -> tick -> DELIVERED with valid HMAC signature', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];

      f.app.intelligence.webhooks.setTransport(async (url, init) => {
        sent.push({ url, headers: init.headers, body: init.body });
        return { status: 202, body: '{"accepted":true}' };
      });

      const sub = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Lead Worker Sink',
        targetUrl: 'https://hooks.example.com/lead-events',
        eventTypes: ['CRM.LEAD.CREATED'],
      });

      f.app.crm.bootstrapDefaults(f.workspace.id);
      f.app.crm.createLead(f.user, f.workspace.id, { title: 'Worker Dispatched Lead' });
      expect(f.app.intelligence.webhooks.ingestPendingOutboxEvents()).toBe(1);

      const beforeTick = f.app.intelligence.webhooks.listDeliveries(actor, { subscriptionId: sub.webhook.id });
      expect(beforeTick).toHaveLength(1);
      expect(beforeTick[0].status).toBe('PENDING');

      const summary = await f.app.intelligence.webhooks.tickDeliveries();
      expect(summary).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLetter: 0, skipped: 0 });
      expect(sent).toHaveLength(1);

      const afterTick = f.app.intelligence.webhooks.listDeliveries(actor, { subscriptionId: sub.webhook.id })[0];
      expect(afterTick.status).toBe('DELIVERED');
      expect(afterTick.attemptCount).toBe(1);
      expect(afterTick.lastHttpStatus).toBe(202);
      expect(afterTick.deliveredAt).toBeTruthy();
      expect(afterTick.claimToken).toBeNull();
      expect(afterTick.leaseExpiresAt).toBeNull();

      const ts = sent[0].headers['x-webhook-timestamp'];
      const v1 = sent[0].headers['x-webhook-signature'].split(',').find((p) => p.startsWith('v1='))!.slice(3);
      expect(f.app.intelligence.webhooks.verifyWebhookSignature(sub.secret, ts, sent[0].body, v1)).toBe(true);

      // Subsequent tick does not re-send already delivered row
      const second = await f.app.intelligence.webhooks.tickDeliveries();
      expect(second.claimed).toBe(0);
      expect(sent).toHaveLength(1);
    });

    it('transitions 500 -> RETRY_WAIT -> retried after nextAttemptAt -> DELIVERED', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      const statuses = [500, 200];
      let calls = 0;

      f.app.intelligence.webhooks.setTransport(async () => {
        const status = statuses[calls++] ?? 200;
        return { status, body: status === 500 ? 'internal error' : 'ok' };
      });

      const sub = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Flaky Sink',
        targetUrl: 'https://hooks.example.com/flaky',
        eventTypes: ['CRM.LEAD.CREATED'],
      });

      const t0 = new Date('2026-12-13T12:00:00.000Z');
      const queued = f.app.intelligence.webhooks.queueWebhook(
        f.workspace.id,
        sub.webhook.id,
        'evt-500',
        '{"event":"test"}',
        'CRM.LEAD.CREATED',
      );
      queued.nextAttemptAt = t0;

      const tick1 = await f.app.intelligence.webhooks.tickDeliveries({ now: t0 });
      expect(tick1).toEqual({ claimed: 1, delivered: 0, retried: 1, deadLetter: 0, skipped: 0 });
      expect(queued.status).toBe('RETRY_WAIT');
      expect(queued.attemptCount).toBe(1);
      expect(queued.lastHttpStatus).toBe(500);
      expect(queued.nextAttemptAt.getTime()).toBeGreaterThan(t0.getTime());

      // Before nextAttemptAt: not claimed
      const tooEarly = await f.app.intelligence.webhooks.tickDeliveries({ now: new Date(t0.getTime() + 500) });
      expect(tooEarly.claimed).toBe(0);
      expect(calls).toBe(1);

      // At/after nextAttemptAt: retried and delivered
      const tick2 = await f.app.intelligence.webhooks.tickDeliveries({
        now: new Date(queued.nextAttemptAt.getTime() + 1),
      });
      expect(tick2).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLetter: 0, skipped: 0 });
      expect(queued.status).toBe('DELIVERED');
      expect(queued.attemptCount).toBe(2);
      expect(calls).toBe(2);
    });

    it('transitions 4xx -> DEAD_LETTER and dispatches replayed deliveries via worker tick', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      let nextStatus = 422;
      let calls = 0;

      f.app.intelligence.webhooks.setTransport(async () => {
        calls += 1;
        return { status: nextStatus, body: nextStatus === 422 ? 'unprocessable' : 'ok' };
      });

      const sub = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Strict Sink',
        targetUrl: 'https://hooks.example.com/strict',
        eventTypes: ['CRM.LEAD.CREATED'],
      });

      const queued = f.app.intelligence.webhooks.queueWebhook(
        f.workspace.id,
        sub.webhook.id,
        'evt-422',
        '{"event":"strict"}',
        'CRM.LEAD.CREATED',
      );

      const tick1 = await f.app.intelligence.webhooks.tickDeliveries();
      expect(tick1).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLetter: 1, skipped: 0 });
      expect(queued.status).toBe('DEAD_LETTER');
      expect(queued.lastHttpStatus).toBe(422);

      // Dead-letter is not retried automatically
      const tick2 = await f.app.intelligence.webhooks.tickDeliveries();
      expect(tick2.claimed).toBe(0);
      expect(calls).toBe(1);

      // Replay queues a new PENDING delivery that gets sent by the worker tick
      nextStatus = 200;
      const replayed = f.app.intelligence.webhooks.replayWebhook(actor, queued.id);
      expect(replayed.status).toBe('PENDING');
      expect(replayed.originalDeliveryId).toBe(queued.id);

      const tick3 = await f.app.intelligence.webhooks.tickDeliveries();
      expect(tick3).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLetter: 0, skipped: 0 });
      expect(replayed.status).toBe('DELIVERED');
      expect(replayed.attemptCount).toBe(1);
      expect(replayed.lastHttpStatus).toBe(200);
      expect(calls).toBe(2);
    });

    it('skips paused and deleted subscriptions without sending', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      let calls = 0;

      f.app.intelligence.webhooks.setTransport(async () => {
        calls += 1;
        return { status: 200, body: 'ok' };
      });

      const pausedSub = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Paused Sink',
        targetUrl: 'https://hooks.example.com/paused',
        eventTypes: ['CRM.LEAD.CREATED'],
      });
      const deletedSub = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Deleted Sink',
        targetUrl: 'https://hooks.example.com/deleted',
        eventTypes: ['CRM.LEAD.CREATED'],
      });

      const d1 = f.app.intelligence.webhooks.queueWebhook(
        f.workspace.id,
        pausedSub.webhook.id,
        'evt-paused',
        '{"id":1}',
        'CRM.LEAD.CREATED',
      );
      const d2 = f.app.intelligence.webhooks.queueWebhook(
        f.workspace.id,
        deletedSub.webhook.id,
        'evt-deleted',
        '{"id":2}',
        'CRM.LEAD.CREATED',
      );

      f.app.intelligence.webhooks.pauseOutgoing(actor, pausedSub.webhook.id);
      f.app.intelligence.webhooks.deleteOutgoing(actor, deletedSub.webhook.id);

      const tickWhilePaused = await f.app.intelligence.webhooks.tickDeliveries();
      expect(tickWhilePaused.claimed).toBe(0);
      expect(calls).toBe(0);
      expect(d1.status).toBe('PENDING');
      expect(d2.status).toBe('PENDING');

      // Resuming the paused subscription allows the pending delivery to be sent on the next tick
      f.app.intelligence.webhooks.resumeOutgoing(actor, pausedSub.webhook.id);
      const tickAfterResume = await f.app.intelligence.webhooks.tickDeliveries();
      expect(tickAfterResume).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLetter: 0, skipped: 0 });
      expect(d1.status).toBe('DELIVERED');
      expect(d2.status).toBe('PENDING');
      expect(calls).toBe(1);
    });

    it('prevents double-sending under concurrent leases and recovers stuck DELIVERING rows after lease expiry', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      let calls = 0;

      f.app.intelligence.webhooks.setTransport(async () => {
        calls += 1;
        return { status: 200, body: 'ok' };
      });

      const sub = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Leased Sink',
        targetUrl: 'https://hooks.example.com/leased',
        eventTypes: ['CRM.LEAD.CREATED'],
      });
      const delivery = f.app.intelligence.webhooks.queueWebhook(
        f.workspace.id,
        sub.webhook.id,
        'evt-lease',
        '{"id":"lease"}',
        'CRM.LEAD.CREATED',
      );

      const t0 = new Date('2026-12-13T12:00:00.000Z');
      const leaseMs = 60_000;

      // Worker 1 claims the delivery and holds an active lease
      const worker1Claimed = f.app.intelligence.webhooks.claimDueDeliveries(10, 'worker-1-token', t0, leaseMs);
      expect(worker1Claimed).toEqual([delivery.id]);
      expect(delivery.status).toBe('DELIVERING');
      expect(delivery.claimToken).toBe('worker-1-token');

      const ticket1 = f.app.intelligence.webhooks.prepareClaimedDelivery(delivery.id, 'worker-1-token', t0);
      expect(ticket1).toBeTruthy();

      // Worker 2 ticks while Worker 1's lease is still valid -> cannot claim or send
      const worker2DuringLease = await f.app.intelligence.webhooks.tickDeliveries({
        now: new Date(t0.getTime() + 30_000),
        claimToken: 'worker-2-token',
        leaseMs,
      });
      expect(worker2DuringLease.claimed).toBe(0);
      expect(calls).toBe(0);

      // Simulate Worker 1 crash: lease expires at t0 + 60_000. Worker 2 recovers and delivers it.
      const afterExpiry = new Date(t0.getTime() + leaseMs + 1_000);
      const worker2Recovery = await f.app.intelligence.webhooks.tickDeliveries({
        now: afterExpiry,
        claimToken: 'worker-2-token',
        leaseMs,
      });
      expect(worker2Recovery).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLetter: 0, skipped: 0 });
      expect(delivery.status).toBe('DELIVERED');
      expect(calls).toBe(1);

      // If crashed Worker 1 wakes up late with its stale claimToken, its completion is fenced/ignored
      const staleCommit = f.app.intelligence.webhooks.completeClaimedDelivery(
        ticket1!,
        { httpStatus: 500, error: 'stale failure', durationMs: 10 },
        afterExpiry,
      );
      expect(staleCommit).toBeNull();
      expect(delivery.status).toBe('DELIVERED');
    });
  });

  describe('Outgoing webhooks: HMAC signatures, rotation, test events, deliveries & replay', () => {
    it('supports multiple outgoing webhooks, HMAC-SHA256 signing, secret rotation, and secret redaction', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);

      const first = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'CRM Lead Sink',
        targetUrl: 'https://hooks.example.com/leads',
        eventTypes: ['CRM.LEAD.CREATED', 'CRM.DEAL.STAGE_CHANGED'],
      });
      const second = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Invoice Sink',
        targetUrl: 'https://hooks.example.com/invoices',
        eventTypes: ['BILLING_INVOICE_PAID'],
      });

      expect(f.app.intelligence.webhooks.listOutgoing(actor)).toHaveLength(2);
      expect(first.secret).toMatch(/^whsec_/);
      expect(JSON.stringify(first.webhook)).not.toContain(first.secret);
      expect(JSON.stringify(f.app.store.state.auditLogs)).not.toContain(first.secret);

      const ts = '1735000000';
      const body = JSON.stringify({ event: 'CRM.LEAD.CREATED', id: 'lead-1' });
      const sig = f.app.intelligence.webhooks.signWebhook(first.webhook.id, ts, body);
      const expected = createHmac('sha256', first.secret).update(`${ts}.${body}`).digest('hex');
      expect(sig).toBe(expected);
      expect(f.app.intelligence.webhooks.verifyWebhookSignature(first.secret, ts, body, sig)).toBe(true);
      await expectAppError(
        () => f.app.intelligence.webhooks.verifyWebhookSignature(first.secret, ts, `${body} `, sig),
        'WEBHOOK_SIGNATURE_INVALID',
        401,
      );

      const rotated = f.app.intelligence.webhooks.rotateOutgoingSecret(actor, first.webhook.id);
      expect(rotated.secret).not.toBe(first.secret);
      const newSig = f.app.intelligence.webhooks.signWebhook(first.webhook.id, ts, body);
      expect(newSig).not.toBe(sig);
      expect(f.app.intelligence.webhooks.verifyWebhookSignature(rotated.secret, ts, body, newSig)).toBe(true);
      await expectAppError(
        () => f.app.intelligence.webhooks.verifyWebhookSignature(first.secret, ts, body, newSig),
        'WEBHOOK_SIGNATURE_INVALID',
        401,
      );
      expect(JSON.stringify(f.app.store.state.auditLogs)).not.toContain(rotated.secret);
      expect(second.webhook.id).not.toBe(first.webhook.id);
    });

    it('sends signed test events, tracks dead-letter/retry deliveries, replays, and ingests emitted CRM events', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      const sent: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
      let nextStatus = 200;

      f.app.intelligence.webhooks.setTransport(async (url, init) => {
        sent.push({ url, headers: init.headers, body: init.body });
        return { status: nextStatus, body: nextStatus === 200 ? '{"ok":true}' : 'bad request' };
      });

      const created = f.app.intelligence.webhooks.createOutgoing(actor, {
        name: 'Test Sink',
        targetUrl: 'https://hooks.example.com/events',
        eventTypes: ['CRM.LEAD.CREATED'],
      });

      const testOk = await f.app.intelligence.webhooks.sendTestEvent(actor, created.webhook.id);
      expect(testOk.status).toBe('DELIVERED');
      expect(testOk.lastHttpStatus).toBe(200);
      expect(sent).toHaveLength(1);
      const ts = sent[0].headers['x-webhook-timestamp'];
      const sigHeader = sent[0].headers['x-webhook-signature'];
      const v1 = sigHeader.split(',').find((p) => p.startsWith('v1='))!.slice(3);
      expect(f.app.intelligence.webhooks.verifyWebhookSignature(created.secret, ts, sent[0].body, v1)).toBe(true);

      // Dead-letter on 400 + replay
      nextStatus = 400;
      const testFail = await f.app.intelligence.webhooks.sendTestEvent(actor, created.webhook.id);
      expect(testFail.status).toBe('DEAD_LETTER');
      expect(testFail.lastHttpStatus).toBe(400);

      const replayed = f.app.intelligence.webhooks.replayWebhook(actor, testFail.id);
      expect(replayed.originalDeliveryId).toBe(testFail.id);
      expect(replayed.status).toBe('PENDING');

      // Real emitted CRM event queues delivery
      f.app.crm.bootstrapDefaults(f.workspace.id);
      f.app.crm.createLead(f.user, f.workspace.id, { title: 'Outbound Lead' });
      const queuedCount = f.app.intelligence.webhooks.ingestPendingOutboxEvents();
      expect(queuedCount).toBeGreaterThanOrEqual(1);
      const deliveries = f.app.intelligence.webhooks.listDeliveries(actor, { subscriptionId: created.webhook.id });
      expect(deliveries.some((d) => d.eventType === 'CRM.LEAD.CREATED')).toBe(true);
    });
  });

  describe('Incoming webhooks: permissions, workspace isolation, IP allowlist, expiry, rate limit & audit', () => {
    it('enforces explicit per-webhook permissions (403 otherwise) and supports crm.*.read wildcard', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);

      // Lead-create-only incoming webhook
      const leadOnly = f.app.intelligence.webhooks.createIncoming(actor, {
        name: 'Website Lead Form',
        permissions: ['crm.lead.create'],
      });

      expect(leadOnly.token).toMatch(/^whin_/);
      expect(leadOnly.url).toBe(`/api/v1/webhooks/in/${leadOnly.token}`);
      expect(JSON.stringify(leadOnly.webhook)).not.toContain(leadOnly.token);
      expect(JSON.stringify(f.app.store.state.auditLogs)).not.toContain(leadOnly.token);

      // Allowed action: crm.lead.create
      const createdLead = await f.app.intelligence.webhooks.executeIncoming({
        tokenOrId: leadOnly.token,
        method: 'POST',
        action: 'crm.lead.create',
        data: { title: 'Webhook Inbound Lead' },
        ipAddress: '203.0.113.10',
      });
      expect(createdLead.status).toBe(201);
      expect((createdLead.data as { title: string }).title).toBe('Webhook Inbound Lead');

      // Audit log records acting user = creator
      const auditRow = f.app.store.state.auditLogs.find(
        (l) => l.action === 'INCOMING_WEBHOOK.EXECUTED' && l.entityId === leadOnly.webhook.id,
      );
      expect(auditRow?.actorUserId).toBe(f.user.id);

      // Disallowed actions must fail with 403 and log DENIED
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: leadOnly.token,
          method: 'POST',
          action: 'crm.deal.create',
          data: { title: 'Unauthorized Deal' },
        }),
        'PERMISSION_DENIED',
        403,
      );
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: leadOnly.token,
          method: 'GET',
          action: 'crm.lead.read',
        }),
        'PERMISSION_DENIED',
        403,
      );

      const logs = f.app.intelligence.webhooks.listIncomingLogs(actor, leadOnly.webhook.id);
      expect(logs.filter((l) => l.outcome === 'DENIED')).toHaveLength(2);
      expect(logs.filter((l) => l.outcome === 'ALLOWED')).toHaveLength(1);

      // Read-only wildcard webhook: crm.*.read
      const readOnly = f.app.intelligence.webhooks.createIncoming(actor, {
        name: 'BI Read-Only Feed',
        permissions: ['crm.*.read'],
      });
      f.app.crmCore.createContact(f.user, f.workspace.id, { firstName: 'Jane', lastName: 'Doe' });

      const leadsRes = await f.app.intelligence.webhooks.executeIncoming({
        tokenOrId: readOnly.token,
        method: 'GET',
        action: 'crm.lead.read',
      });
      expect(leadsRes.status).toBe(200);
      const contactsRes = await f.app.intelligence.webhooks.executeIncoming({
        tokenOrId: readOnly.token,
        method: 'GET',
        action: 'crm.contact.read',
      });
      expect(contactsRes.status).toBe(200);

      // Wildcard crm.*.read must NOT permit writes
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: readOnly.token,
          method: 'POST',
          action: 'crm.contact.create',
          data: { firstName: 'Blocked', lastName: 'User' },
        }),
        'PERMISSION_DENIED',
        403,
      );
    });

    it('enforces workspace isolation, IP allowlist, expiry, pause/resume, rate limit, rotation, and actingUserId', async () => {
      const f = await fullApp();
      const actor = actorOf(f.app, f.user, f.workspace.id);
      const other = await otherTenant(f.app);
      const otherLead = (() => {
        f.app.crm.bootstrapDefaults(other.workspace.id);
        return f.app.crm.createLead(other.user, other.workspace.id, { title: 'Other Workspace Lead' });
      })();

      const member = await addMember(f.app, f.user, f.workspace.id, 'webhook-actor', [
        ['crm.contact.create', 'WORKSPACE'],
        ['crm.lead.read', 'WORKSPACE'],
        ['task.create', 'WORKSPACE'],
      ]);

      const hook = f.app.intelligence.webhooks.createIncoming(actor, {
        name: 'Partner Connector',
        permissions: ['crm.contact.create', 'crm.lead.read', 'task.create'],
        actingUserId: member.user.id,
        ipAllowlist: ['203.0.113.0/24', '198.51.100.42'],
        expiresAt: new Date(Date.now() + 60_000),
        rateLimitPerMinute: 2,
      });

      // IP not in allowlist -> 403
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: hook.token,
          method: 'POST',
          action: 'crm.contact.create',
          data: { firstName: 'Blocked', lastName: 'IP' },
          ipAddress: '192.0.2.99',
        }),
        'WEBHOOK_IP_DENIED',
        403,
      );

      // Allowed IP in CIDR -> succeeds as member.user
      const res1 = await f.app.intelligence.webhooks.executeIncoming({
        tokenOrId: hook.token,
        method: 'POST',
        action: 'crm.contact.create',
        data: { firstName: 'Allowed', lastName: 'Contact' },
        ipAddress: '203.0.113.55',
      });
      expect(res1.status).toBe(201);
      const audit = f.app.store.state.auditLogs.find(
        (l) => l.action === 'INCOMING_WEBHOOK.EXECUTED' && l.entityId === hook.webhook.id,
      );
      expect(audit?.actorUserId).toBe(member.user.id);

      // Cross-workspace record lookup fails (scoped strictly to hook.workspaceId)
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: hook.token,
          method: 'GET',
          action: 'crm.lead.read',
          data: { id: otherLead.id },
          ipAddress: '198.51.100.42',
        }),
        'NOT_FOUND',
        404,
      );

      // 3rd call in the same minute hits rate limit (limit = 2)
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: hook.token,
          method: 'POST',
          action: 'task.create',
          data: { title: 'Rate limited task' },
          ipAddress: '198.51.100.42',
        }),
        'RATE_LIMITED',
        429,
      );

      // Expiry check
      resetRateLimits();
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: hook.token,
          method: 'POST',
          action: 'task.create',
          data: { title: 'Expired task' },
          ipAddress: '198.51.100.42',
          now: new Date(Date.now() + 120_000),
        }),
        'WEBHOOK_EXPIRED',
        401,
      );

      // Pause & resume
      f.app.intelligence.webhooks.pauseIncoming(actor, hook.webhook.id);
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: hook.token,
          method: 'POST',
          action: 'task.create',
          data: { title: 'Paused task' },
          ipAddress: '198.51.100.42',
        }),
        'WEBHOOK_PAUSED',
        403,
      );
      f.app.intelligence.webhooks.resumeIncoming(actor, hook.webhook.id);

      // Token rotation invalidates old token and activates new token
      const rotated = f.app.intelligence.webhooks.rotateIncomingToken(actor, hook.webhook.id);
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: hook.token,
          method: 'POST',
          action: 'task.create',
          data: { title: 'Old token' },
          ipAddress: '198.51.100.42',
        }),
        'WEBHOOK_TOKEN_INVALID',
        401,
      );
      const taskRes = await f.app.intelligence.webhooks.executeIncoming({
        tokenOrId: rotated.token,
        method: 'POST',
        action: 'task.create',
        data: { title: 'Created via rotated webhook' },
        ipAddress: '198.51.100.42',
      });
      expect(taskRes.status).toBe(201);
    });

    it('requires webhook.manage permission (assignable in roles) to manage webhooks', async () => {
      const f = await fullApp();
      const readOnlyUser = await addMember(f.app, f.user, f.workspace.id, 'viewer', [['webhook.read', 'WORKSPACE']]);
      const managerUser = await addMember(f.app, f.user, f.workspace.id, 'manager', [
        ['webhook.read', 'WORKSPACE'],
        ['webhook.manage', 'WORKSPACE'],
        ['crm.lead.create', 'WORKSPACE'],
      ]);

      const viewerActor = actorOf(f.app, readOnlyUser.user, f.workspace.id);
      const managerActor = actorOf(f.app, managerUser.user, f.workspace.id);

      expect(f.app.intelligence.webhooks.listIncoming(viewerActor)).toEqual([]);
      await expectAppError(
        () =>
          f.app.intelligence.webhooks.createIncoming(viewerActor, {
            name: 'Denied',
            permissions: ['crm.lead.create'],
          }),
        'PERMISSION_DENIED',
        403,
      );
      await expectAppError(
        () =>
          f.app.intelligence.webhooks.createOutgoing(viewerActor, {
            name: 'Denied',
            targetUrl: 'https://hooks.example.com/a',
            eventTypes: ['CRM.LEAD.CREATED'],
          }),
        'PERMISSION_DENIED',
        403,
      );

      const created = f.app.intelligence.webhooks.createIncoming(managerActor, {
        name: 'Allowed by role',
        permissions: ['crm.lead.create'],
      });
      expect(created.webhook.name).toBe('Allowed by role');
    });

    it('refuses (403 naming the permission) to grant incoming webhook permissions not held by acting user or admin on create/update', async () => {
      const f = await fullApp();
      const ownerActor = actorOf(f.app, f.user, f.workspace.id);

      // Admin with webhook.manage + crm.lead.read ONLY (lacks crm.deal.delete & crm.deal.read)
      const limitedAdmin = await addMember(f.app, f.user, f.workspace.id, 'limited-admin', [
        ['webhook.read', 'WORKSPACE'],
        ['webhook.manage', 'WORKSPACE'],
        ['crm.lead.read', 'WORKSPACE'],
        ['crm.contact.read', 'WORKSPACE'],
        ['crm.company.read', 'WORKSPACE'],
      ]);
      const limitedAdminActor = actorOf(f.app, limitedAdmin.user, f.workspace.id);

      // Acting user who only holds crm.lead.read (lacks crm.lead.delete)
      const restrictedMember = await addMember(f.app, f.user, f.workspace.id, 'restricted-actor', [
        ['crm.lead.read', 'WORKSPACE'],
      ]);

      // 1. Create refused when acting user lacks requested permission (even when created by workspace owner)
      const errActingCreate = await expectAppError(
        () =>
          f.app.intelligence.webhooks.createIncoming(ownerActor, {
            name: 'Escalated acting user',
            permissions: ['crm.lead.read', 'crm.lead.delete'],
            actingUserId: restrictedMember.user.id,
          }),
        'PERMISSION_DENIED',
        403,
      );
      expect(errActingCreate.message).toContain('crm.lead.delete');

      // 2. Create refused when admin lacks requested permission (even when acting user is the owner who holds it!)
      const errAdminCreate = await expectAppError(
        () =>
          f.app.intelligence.webhooks.createIncoming(limitedAdminActor, {
            name: 'Escalated admin',
            permissions: ['crm.deal.delete'],
            actingUserId: f.user.id,
          }),
        'PERMISSION_DENIED',
        403,
      );
      expect(errAdminCreate.message).toContain('crm.deal.delete');

      // 3. Create refused for wildcard crm.*.read when admin lacks one expanded permission (crm.deal.read)
      const errWildcard = await expectAppError(
        () =>
          f.app.intelligence.webhooks.createIncoming(limitedAdminActor, {
            name: 'Escalated wildcard',
            permissions: ['crm.*.read'],
            actingUserId: f.user.id,
          }),
        'PERMISSION_DENIED',
        403,
      );
      expect(errWildcard.message).toContain('crm.deal.read');

      // 4. Create succeeds when both admin and acting user hold crm.lead.read
      const validHook = f.app.intelligence.webhooks.createIncoming(limitedAdminActor, {
        name: 'Scoped Lead Reader',
        permissions: ['crm.lead.read'],
        actingUserId: restrictedMember.user.id,
      });

      // 5. Update refused when adding a permission the acting user lacks (must not mutate name or permissions)
      const errUpdateActing = await expectAppError(
        () =>
          f.app.intelligence.webhooks.updateIncoming(ownerActor, validHook.webhook.id, {
            name: 'Should Not Persist',
            permissions: ['crm.lead.read', 'crm.lead.delete'],
          }),
        'PERMISSION_DENIED',
        403,
      );
      expect(errUpdateActing.message).toContain('crm.lead.delete');
      const afterFailedUpdate1 = f.app.intelligence.webhooks.getIncoming(ownerActor, validHook.webhook.id);
      expect(afterFailedUpdate1.name).toBe('Scoped Lead Reader');
      expect(afterFailedUpdate1.permissions).toEqual(['crm.lead.read']);

      // 6. Update refused when admin lacks the newly granted permission (even if acting user is switched to owner)
      const errUpdateAdmin = await expectAppError(
        () =>
          f.app.intelligence.webhooks.updateIncoming(limitedAdminActor, validHook.webhook.id, {
            permissions: ['crm.lead.read', 'crm.deal.create'],
            actingUserId: f.user.id,
          }),
        'PERMISSION_DENIED',
        403,
      );
      expect(errUpdateAdmin.message).toContain('crm.deal.create');

      // 7. Update refused when switching actingUserId to a user who lacks an existing permission on the webhook
      const ownerHook = f.app.intelligence.webhooks.createIncoming(ownerActor, {
        name: 'Owner Delete Hook',
        permissions: ['crm.lead.delete'],
        actingUserId: f.user.id,
      });
      const errSwapActing = await expectAppError(
        () =>
          f.app.intelligence.webhooks.updateIncoming(ownerActor, ownerHook.webhook.id, {
            actingUserId: restrictedMember.user.id,
          }),
        'PERMISSION_DENIED',
        403,
      );
      expect(errSwapActing.message).toContain('crm.lead.delete');
      expect(f.app.intelligence.webhooks.getIncoming(ownerActor, ownerHook.webhook.id).actingUserId).toBe(f.user.id);

      // 8. Existing runtime check still blocks execution if permissions are later revoked from acting user's role
      const lead = (() => {
        f.app.crm.bootstrapDefaults(f.workspace.id);
        return f.app.crm.createLead(f.user, f.workspace.id, { title: 'Runtime Check Lead' });
      })();
      const allowedBeforeRevoke = await f.app.intelligence.webhooks.executeIncoming({
        tokenOrId: validHook.token,
        method: 'GET',
        action: 'crm.lead.read',
      });
      expect(allowedBeforeRevoke.status).toBe(200);
      expect(lead.id).toBeTruthy();

      f.app.roles.replacePermissions(f.user, f.workspace.id, restrictedMember.role.id, []);
      await expectAppError(
        f.app.intelligence.webhooks.executeIncoming({
          tokenOrId: validHook.token,
          method: 'GET',
          action: 'crm.lead.read',
        }),
        'PERMISSION_DENIED',
        403,
      );
    });
  });
});
