import { Injectable, Logger, Optional, type Type } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { RhinoException } from '../errors/rhino-exception';
import {
  ResourceRequest,
  type ResourceRequestContext,
} from '../requests/resource-request';
import type { ModelRegistration } from '../interfaces/rhino-config.interface';
import { formatZodErrors } from '../utils/zod-errors';

/**
 * The result of running a request class without throwing. Used by the nested
 * executor, which has to wrap failures in its own envelope
 * (`{ message, operationIndex, errors }`) rather than Rhino's.
 */
export type RequestClassOutcome =
  | { ok: true; data: Record<string, any> }
  | { ok: 'forbidden' }
  | { ok: false; errors: Record<string, string[]> };

/**
 * Resolves and runs a model's request class for the `store` / `update` action.
 *
 * This is a deliberately SEPARATE, async path: `ValidationService.validateForAction`
 * stays synchronous (it runs inside the nested `$transaction` callback and is
 * called from several places), while `rules()` and `prepare()` are allowed to
 * be async. Do not merge the two.
 *
 * `ModuleRef` is optional so the service works in lightweight unit tests that
 * construct it without a Nest container; in that case the class is instantiated
 * directly via `new`.
 */
@Injectable()
export class RequestClassService {
  private readonly logger = new Logger(RequestClassService.name);

  constructor(@Optional() private readonly moduleRef?: ModuleRef) {}

  /**
   * The request class registered for this model + action, instantiated, or
   * `null` when the model declares none. Resolution is per action: a model may
   * register only `store` and leave `update` on the legacy path.
   */
  resolve(reg: ModelRegistration, action: 'store' | 'update'): ResourceRequest | null {
    const Cls = reg?.requests?.[action];
    if (!Cls) return null;
    return this.instantiate(Cls as Type<ResourceRequest>);
  }

  /**
   * Prefer the DI container, fall back to direct construction — the same shape
   * `AuthHooksService.resolve` uses for lifecycle-hook classes.
   *
   * A class that is NOT a registered provider is constructed with no
   * arguments, so any constructor dependency would silently be `undefined`.
   * That is worth a warning, so log one when the container lookup fails for a
   * class that declares constructor parameters.
   */
  private instantiate(Cls: Type<ResourceRequest>): ResourceRequest | null {
    if (this.moduleRef) {
      try {
        const instance = this.moduleRef.get(Cls, { strict: false });
        if (instance) return instance as ResourceRequest;
      } catch {
        /* not registered as a provider — construct directly below */
      }
    }
    if (Cls.length > 0) {
      this.logger.warn(
        `Request class ${Cls.name} declares constructor dependencies but is not a registered provider; ` +
          `it will be constructed with no arguments and its dependencies will be undefined. ` +
          `Add it to the providers of a module that imports RhinoModule.`,
      );
    }
    try {
      return new Cls();
    } catch {
      return null;
    }
  }

  /**
   * Run the pipeline and THROW on failure — `RhinoException.forbidden()` for a
   * rejected `authorize`, `RhinoException.validationFailed()` for rule
   * failures. This is what `GlobalController` uses.
   *
   * Accepts either an already-resolved instance (from `resolve`) or the class
   * itself, which is then resolved through the container.
   */
  async run(
    target: ResourceRequest | Type<ResourceRequest>,
    ctx: ResourceRequestContext,
  ): Promise<Record<string, any>> {
    const outcome = await this.attempt(target, ctx);
    if (outcome.ok === 'forbidden') {
      // Hard-coded, identical to a policy denial: a request class may not
      // customize the message, so a denial cannot leak why it was denied.
      throw RhinoException.forbidden('This action is unauthorized.');
    }
    if (outcome.ok === false) {
      throw RhinoException.validationFailed(outcome.errors);
    }
    return outcome.data;
  }

  /**
   * Run the pipeline and REPORT the outcome instead of throwing, for callers
   * that own their own error envelope (the nested executor).
   *
   * Order is `prepare?` → `authorize` → `rules` → `safeParse`, matching
   * Laravel's `prepareForValidation` → `passesAuthorization` → validate, so
   * `authorize` always sees normalized input.
   */
  async attempt(
    target: ResourceRequest | Type<ResourceRequest>,
    ctx: ResourceRequestContext,
  ): Promise<RequestClassOutcome> {
    const instance =
      typeof target === 'function'
        ? this.instantiate(target as Type<ResourceRequest>)
        : target;
    if (!instance) {
      // A registered-but-unconstructable class must never mean "no validation".
      throw new Error('Rhino: the configured request class could not be instantiated.');
    }

    let input: Record<string, any> = ctx.input ?? {};
    if (typeof (instance as any).prepare === 'function') {
      const prepared = await (instance as any).prepare(input, { ...ctx, input });
      // A non-object return (null, undefined, a scalar, an array) means
      // "no change" — prepare() never throws away the input by accident.
      if (prepared && typeof prepared === 'object' && !Array.isArray(prepared)) {
        input = prepared as Record<string, any>;
      }
    }

    const effectiveCtx: ResourceRequestContext = { ...ctx, input };

    const authorized = await instance.authorize(effectiveCtx);
    if (!authorized) return { ok: 'forbidden' };

    const schema = await instance.rules(effectiveCtx);
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      return { ok: false, errors: formatZodErrors(parsed.error) };
    }
    return { ok: true, data: parsed.data as Record<string, any> };
  }
}
