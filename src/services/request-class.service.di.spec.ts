import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { RequestClassService } from './request-class.service';
import { ResourceRequest, type ResourceRequestContext } from '../requests/resource-request';
import type { ModelRegistration } from '../interfaces/rhino-config.interface';

/**
 * Row 18 — ModuleRef resolution against a REAL Nest container, not a mock.
 *
 * Hazard H-9: `moduleRef.get(Cls, { strict: false })` only finds a class that
 * is a registered provider. Anything else falls back to `new Cls()`, which
 * would leave an injected dependency `undefined` — so the "registered provider
 * receives its service" case has to be proved through a real container.
 */

@Injectable()
class ClockService {
  now(): string {
    return '2026-09-17T00:00:00.000Z';
  }
}

@Injectable()
class StampedRequest extends ResourceRequest {
  constructor(private readonly clock: ClockService) {
    super();
  }

  override prepare(input: Record<string, any>) {
    // Only works if `clock` was actually injected.
    return { ...input, stampedAt: this.clock.now() };
  }

  rules() {
    return z.object({ title: z.string(), stampedAt: z.string() });
  }
}

/** Same shape, deliberately NOT registered as a provider. */
class UnregisteredRequest extends ResourceRequest {
  rules() {
    return z.object({ title: z.string() });
  }
}

/** Async rules through the container, to prove the await is real. */
@Injectable()
class AsyncRegisteredRequest extends ResourceRequest {
  constructor(private readonly clock: ClockService) {
    super();
  }
  async rules() {
    await Promise.resolve();
    return z.object({ title: z.string().min(2), at: z.string() });
  }
  override async prepare(input: Record<string, any>) {
    await Promise.resolve();
    return { ...input, at: this.clock.now() };
  }
}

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

describe('RequestClassService — real DI container (row 18)', () => {
  let service: RequestClassService;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [ClockService, StampedRequest, AsyncRegisteredRequest, RequestClassService],
    }).compile();
    // Nest injects the module's own ModuleRef into the @Optional constructor
    // parameter, so this is the real resolution path a consuming app gets.
    service = moduleRef.get(RequestClassService);
    expect((service as any).moduleRef).toBeInstanceOf(ModuleRef);
  });

  it('a registered request class receives its injected service', async () => {
    const reg = { model: 'Task', requests: { store: StampedRequest } } as unknown as ModelRegistration;
    const instance = service.resolve(reg, 'store');
    expect(instance).toBeInstanceOf(StampedRequest);

    const data = await service.run(instance!, ctx({ input: { title: 'x' } }));
    expect(data).toEqual({ title: 'x', stampedAt: '2026-09-17T00:00:00.000Z' });
  });

  it('resolves the SAME singleton instance the container holds', () => {
    const reg = { model: 'Task', requests: { store: StampedRequest } } as unknown as ModelRegistration;
    expect(service.resolve(reg, 'store')).toBe(service.resolve(reg, 'store'));
  });

  it('an unregistered zero-arg class is still constructed via `new`', async () => {
    const reg = {
      model: 'Task',
      requests: { store: UnregisteredRequest },
    } as unknown as ModelRegistration;
    const first = service.resolve(reg, 'store');
    const second = service.resolve(reg, 'store');
    expect(first).toBeInstanceOf(UnregisteredRequest);
    // Not a container singleton — a fresh instance each time.
    expect(first).not.toBe(second);
    await expect(service.run(first!, ctx({ input: { title: 'ok' } }))).resolves.toEqual({
      title: 'ok',
    });
  });

  it('awaits an async prepare and an async rules on a container-resolved class', async () => {
    const reg = {
      model: 'Task',
      requests: { store: AsyncRegisteredRequest },
    } as unknown as ModelRegistration;
    const instance = service.resolve(reg, 'store');
    await expect(service.run(instance!, ctx({ input: { title: 'ab' } }))).resolves.toEqual({
      title: 'ab',
      at: '2026-09-17T00:00:00.000Z',
    });
    const err = await service.run(instance!, ctx({ input: { title: 'a' } })).catch((e) => e);
    expect(err.getStatus()).toBe(422);
  });
});
