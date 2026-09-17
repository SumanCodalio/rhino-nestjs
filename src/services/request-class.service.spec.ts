import { z } from 'zod';
import { RequestClassService } from './request-class.service';
import { ResourceRequest, type ResourceRequestContext } from '../requests/resource-request';
import { RhinoException } from '../errors/rhino-exception';
import type { ModelRegistration } from '../interfaces/rhino-config.interface';

function ctx(over: Partial<ResourceRequestContext> = {}): ResourceRequestContext {
  return {
    user: undefined,
    organization: undefined,
    routeGroup: null,
    action: 'store',
    record: null,
    input: {},
    ...over,
  };
}

class TitleRequest extends ResourceRequest {
  rules() {
    return z.object({ title: z.string().min(1) });
  }
}

describe('RequestClassService', () => {
  // -------------------------------------------------------------------
  // resolve()
  // -------------------------------------------------------------------
  it('returns null when the model registers no request class for the action', () => {
    const svc = new RequestClassService();
    const reg = { model: 'Task' } as ModelRegistration;
    expect(svc.resolve(reg, 'store')).toBeNull();
    expect(svc.resolve(reg, 'update')).toBeNull();
  });

  it('resolves per action — a store-only registration leaves update alone', () => {
    const svc = new RequestClassService();
    const reg = { model: 'Task', requests: { store: TitleRequest } } as ModelRegistration;
    expect(svc.resolve(reg, 'store')).toBeInstanceOf(TitleRequest);
    expect(svc.resolve(reg, 'update')).toBeNull();
  });

  // -------------------------------------------------------------------
  // DI resolution (H-9)
  // -------------------------------------------------------------------
  it('prefers the DI container when the class is a registered provider', () => {
    const provided = new TitleRequest();
    const moduleRef: any = { get: jest.fn().mockReturnValue(provided) };
    const svc = new RequestClassService(moduleRef);
    const reg = { model: 'Task', requests: { store: TitleRequest } } as ModelRegistration;

    expect(svc.resolve(reg, 'store')).toBe(provided);
    expect(moduleRef.get).toHaveBeenCalledWith(TitleRequest, { strict: false });
  });

  it('falls back to `new` when the container lookup throws', () => {
    const moduleRef: any = {
      get: jest.fn(() => {
        throw new Error('not a provider');
      }),
    };
    const svc = new RequestClassService(moduleRef);
    const reg = { model: 'Task', requests: { store: TitleRequest } } as ModelRegistration;
    expect(svc.resolve(reg, 'store')).toBeInstanceOf(TitleRequest);
  });

  it('warns when an unregistered class declares constructor dependencies', () => {
    class NeedsDeps extends ResourceRequest {
      constructor(private readonly clock: { now(): Date }) {
        super();
      }
      rules() {
        return z.object({});
      }
    }
    const moduleRef: any = {
      get: jest.fn(() => {
        throw new Error('not a provider');
      }),
    };
    const svc = new RequestClassService(moduleRef);
    const warn = jest
      .spyOn((svc as any).logger, 'warn')
      .mockImplementation(() => undefined);

    const reg = { model: 'Task', requests: { store: NeedsDeps } } as unknown as ModelRegistration;
    expect(svc.resolve(reg, 'store')).toBeInstanceOf(NeedsDeps);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('NeedsDeps');
  });

  it('does not warn for a zero-argument class constructed via `new`', () => {
    const svc = new RequestClassService();
    const warn = jest
      .spyOn((svc as any).logger, 'warn')
      .mockImplementation(() => undefined);
    const reg = { model: 'Task', requests: { store: TitleRequest } } as ModelRegistration;
    svc.resolve(reg, 'store');
    expect(warn).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------
  // run() — the throwing path used by GlobalController
  // -------------------------------------------------------------------
  it('returns the parsed output and drops fields with no rule', async () => {
    const svc = new RequestClassService();
    const data = await svc.run(TitleRequest, ctx({ input: { title: 'Hi', sneaky: 1 } }));
    expect(data).toEqual({ title: 'Hi' });
  });

  it('accepts an already-resolved instance as well as the class', async () => {
    const svc = new RequestClassService();
    const data = await svc.run(new TitleRequest(), ctx({ input: { title: 'Hi' } }));
    expect(data).toEqual({ title: 'Hi' });
  });

  it('throws a 403 with the policy-denial message when authorize returns false', async () => {
    class Denied extends ResourceRequest {
      override authorize() {
        return false;
      }
      rules() {
        return z.object({ title: z.string() });
      }
    }
    const svc = new RequestClassService();
    await expect(svc.run(Denied, ctx({ input: { title: 'Hi' } }))).rejects.toMatchObject({
      status: 403,
      code: 'FORBIDDEN',
    });
    await svc.run(Denied, ctx({ input: {} })).catch((e: RhinoException) => {
      expect(e.getResponse()).toEqual({
        code: 'FORBIDDEN',
        message: 'This action is unauthorized.',
      });
    });
  });

  it('awaits an async authorize', async () => {
    class AsyncDenied extends ResourceRequest {
      override async authorize() {
        return false;
      }
      rules() {
        return z.object({});
      }
    }
    const svc = new RequestClassService();
    await expect(svc.run(AsyncDenied, ctx())).rejects.toBeInstanceOf(RhinoException);
  });

  it('throws a 422 with the shared {field: [message]} shape on rule failure', async () => {
    const svc = new RequestClassService();
    const err = await svc.run(TitleRequest, ctx({ input: { title: '' } })).catch((e) => e);
    expect(err).toBeInstanceOf(RhinoException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Validation failed',
    });
    expect(err.getResponse().details.errors.title).toHaveLength(1);
  });

  it('awaits an async rules()', async () => {
    class AsyncRules extends ResourceRequest {
      async rules() {
        return z.object({ title: z.string() });
      }
    }
    const svc = new RequestClassService();
    await expect(svc.run(AsyncRules, ctx({ input: { title: 'ok' } }))).resolves.toEqual({
      title: 'ok',
    });
  });

  // -------------------------------------------------------------------
  // prepare()
  // -------------------------------------------------------------------
  it('runs prepare before authorize and before rules', async () => {
    const order: string[] = [];
    class Ordered extends ResourceRequest {
      override prepare(input: Record<string, any>) {
        order.push('prepare');
        return { ...input, title: String(input.title ?? '').trim() };
      }
      override authorize(c: ResourceRequestContext) {
        order.push('authorize');
        // authorize sees the NORMALIZED input
        expect(c.input.title).toBe('Trimmed');
        return true;
      }
      rules(c: ResourceRequestContext) {
        order.push('rules');
        expect(c.input.title).toBe('Trimmed');
        return z.object({ title: z.string() });
      }
    }
    const svc = new RequestClassService();
    await expect(svc.run(Ordered, ctx({ input: { title: '  Trimmed  ' } }))).resolves.toEqual({
      title: 'Trimmed',
    });
    expect(order).toEqual(['prepare', 'authorize', 'rules']);
  });

  it('awaits an async prepare', async () => {
    class AsyncPrepare extends ResourceRequest {
      override async prepare(input: Record<string, any>) {
        return { ...input, title: 'from-prepare' };
      }
      rules() {
        return z.object({ title: z.string() });
      }
    }
    const svc = new RequestClassService();
    await expect(svc.run(AsyncPrepare, ctx({ input: {} }))).resolves.toEqual({
      title: 'from-prepare',
    });
  });

  it('drops a field prepare() adds when no rule covers it', async () => {
    class AddsUncovered extends ResourceRequest {
      override prepare(input: Record<string, any>) {
        return { ...input, serverOnly: 'x' };
      }
      rules() {
        return z.object({ title: z.string() });
      }
    }
    const svc = new RequestClassService();
    await expect(svc.run(AddsUncovered, ctx({ input: { title: 'a' } }))).resolves.toEqual({
      title: 'a',
    });
  });

  it('treats a non-object prepare() return as "no change"', async () => {
    for (const bad of [null, undefined, 42, 'nope', ['a']] as any[]) {
      class BadPrepare extends ResourceRequest {
        override prepare() {
          return bad;
        }
        rules() {
          return z.object({ title: z.string() });
        }
      }
      const svc = new RequestClassService();
      await expect(svc.run(BadPrepare, ctx({ input: { title: 'kept' } }))).resolves.toEqual({
        title: 'kept',
      });
    }
  });

  // -------------------------------------------------------------------
  // attempt() — the reporting path used by NestedService
  // -------------------------------------------------------------------
  it('attempt() reports outcomes instead of throwing', async () => {
    class Denied extends ResourceRequest {
      override authorize() {
        return false;
      }
      rules() {
        return z.object({});
      }
    }
    const svc = new RequestClassService();
    expect(await svc.attempt(TitleRequest, ctx({ input: { title: 'a' } }))).toEqual({
      ok: true,
      data: { title: 'a' },
    });
    expect(await svc.attempt(Denied, ctx())).toEqual({ ok: 'forbidden' });
    expect(await svc.attempt(TitleRequest, ctx({ input: {} }))).toMatchObject({ ok: false });
  });

  it('receives the full context — user, organization, routeGroup, record', async () => {
    const seen: ResourceRequestContext[] = [];
    class Spy extends ResourceRequest {
      rules(c: ResourceRequestContext) {
        seen.push(c);
        return z.object({});
      }
    }
    const svc = new RequestClassService();
    await svc.run(
      Spy,
      ctx({
        user: { id: 1 },
        organization: { id: 9 },
        routeGroup: 'admin',
        action: 'update',
        record: { id: 5, status: 'todo' },
        input: {},
      }),
    );
    expect(seen[0]).toMatchObject({
      user: { id: 1 },
      organization: { id: 9 },
      routeGroup: 'admin',
      action: 'update',
      record: { id: 5, status: 'todo' },
    });
  });

  it('fails loudly rather than silently skipping when a class cannot be built', async () => {
    class Unbuildable extends ResourceRequest {
      constructor() {
        super();
        throw new Error('boom');
      }
      rules() {
        return z.object({});
      }
    }
    const svc = new RequestClassService();
    await expect(svc.attempt(Unbuildable, ctx())).rejects.toThrow(
      /could not be instantiated/,
    );
  });
});
