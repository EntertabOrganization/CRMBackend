/**
 * The app context is cached on globalThis so Next.js dev hot reloads keep in-memory state.
 * A context cached by older code must be rebuilt, otherwise routes call service methods that
 * the stale instances lack (seen as "appContext.ready is not a function" and
 * "appContext.auth.listSessions is not a function").
 */
type CachedGlobal = typeof globalThis & { __trueAgentAppContext?: unknown };

describe('app context cache', () => {
  const state = globalThis as CachedGlobal;
  let saved: unknown;
  beforeEach(() => {
    saved = state.__trueAgentAppContext;
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
  });
  afterEach(() => {
    state.__trueAgentAppContext = saved;
    jest.restoreAllMocks();
  });

  const load = () => {
    let mod!: typeof import('../src/server/app-context');
    jest.isolateModules(() => {
      mod = require('../src/server/app-context');
    });
    return mod.appContext;
  };

  it('rebuilds a cached context that predates ready()', () => {
    state.__trueAgentAppContext = { auth: {} };
    const ctx = load();
    expect(typeof ctx.ready).toBe('function');
    expect(state.__trueAgentAppContext).toBe(ctx);
  });

  it('rebuilds a cached context whose AuthService is an older class without listSessions', () => {
    const fresh = load();
    class AuthService {
      // Older shape: no listSessions.
      signIn() {}
    }
    state.__trueAgentAppContext = { ...fresh, auth: new AuthService() };
    const ctx = load();
    expect(ctx).not.toBe(fresh);
    expect(typeof ctx.auth.listSessions).toBe('function');
  });

  it('reuses a cached context built from the same code', () => {
    const first = load();
    const second = load();
    expect(second).toBe(first);
  });
});
