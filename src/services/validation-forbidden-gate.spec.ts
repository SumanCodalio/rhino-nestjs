import { z } from 'zod';
import { ValidationService } from './validation.service';
import { ResourcePolicy } from '../policies/resource-policy';
import type { ModelRegistration } from '../interfaces/rhino-config.interface';

/**
 * `checkForbiddenFields` was extracted out of `validateForAction` so the
 * request-class path can run the identical policy gate on the identical raw
 * input (hazard H-1). This suite pins the extracted method's contract AND
 * asserts that the legacy caller still reports exactly what it used to, so the
 * refactor cannot drift.
 */

class NarrowPolicy extends ResourcePolicy {
  override permittedAttributesForCreate() {
    return ['title', 'body'];
  }
  override permittedAttributesForUpdate() {
    return ['title'];
  }
}

const org = { id: 1 };

function reg(over: Partial<ModelRegistration> = {}): ModelRegistration {
  return { model: 'post', ...over } as ModelRegistration;
}

describe('ValidationService.checkForbiddenFields', () => {
  const svc = new ValidationService();

  it('passes everything through when the policy allows ["*"]', () => {
    const out = svc.checkForbiddenFields({ title: 'a', anything: 1 }, reg(), {
      action: 'store',
      user: {},
      organization: org,
    });
    expect(out.forbidden).toBeUndefined();
    expect(out.allowAllFields).toBe(true);
    expect(out.input).toEqual({ title: 'a', anything: 1 });
  });

  it('strips the framework-managed organization fields inside a tenant context', () => {
    const out = svc.checkForbiddenFields(
      { title: 'a', organizationId: 99, organization_id: 98 },
      reg(),
      { action: 'store', user: {}, organization: org },
    );
    expect(out.input).toEqual({ title: 'a' });
  });

  it('leaves organizationId alone when there is no tenant context', () => {
    const out = svc.checkForbiddenFields({ title: 'a', organizationId: 99 }, reg(), {
      action: 'store',
      user: {},
      organization: undefined,
    });
    expect(out.input).toEqual({ title: 'a', organizationId: 99 });
  });

  it('reports the forbidden keys for the create gate', () => {
    const out = svc.checkForbiddenFields(
      { title: 'a', body: 'b', secret: 'x', budget: 1 },
      reg({ policy: NarrowPolicy }),
      { action: 'store', user: {}, organization: org },
    );
    expect(out.forbidden).toEqual(['secret', 'budget']);
  });

  it('uses the UPDATE permitted list for the update action', () => {
    const out = svc.checkForbiddenFields(
      { title: 'a', body: 'b' },
      reg({ policy: NarrowPolicy }),
      { action: 'update', user: {}, organization: org },
    );
    // `body` is permitted on create but not on update.
    expect(out.forbidden).toEqual(['body']);
  });

  it('never mutates the caller\'s object', () => {
    const data = { title: 'a', organizationId: 7 };
    svc.checkForbiddenFields(data, reg(), { action: 'store', user: {}, organization: org });
    expect(data).toEqual({ title: 'a', organizationId: 7 });
  });

  it('the legacy validateForAction still reports the same forbidden envelope', () => {
    const result = svc.validateForAction(
      { title: 'a', secret: 'x' },
      reg({ policy: NarrowPolicy, validation: z.object({ title: z.string() }) }),
      { action: 'store', user: {}, organization: org },
    );
    expect(result).toEqual({
      valid: false,
      forbiddenFields: ['secret'],
      errors: { _forbidden: ['secret'] },
    });
  });

  it('the legacy path still narrows the schema to permitted fields', () => {
    const result = svc.validateForAction(
      { title: 'a' },
      reg({
        policy: NarrowPolicy,
        // `body` is required by the schema but not permitted on update, so the
        // pick() narrowing must drop it rather than 422.
        validationUpdate: z.object({ title: z.string(), body: z.string() }),
      }),
      { action: 'update', user: {}, organization: org },
    );
    expect(result.valid).toBe(true);
    expect(result.data).toEqual({ title: 'a' });
  });

  it('the legacy path still passes through when no schema is registered', () => {
    const result = svc.validateForAction({ title: 'a', extra: 2 }, reg(), {
      action: 'store',
      user: {},
      organization: org,
    });
    expect(result).toEqual({ valid: true, data: { title: 'a', extra: 2 } });
  });
});
