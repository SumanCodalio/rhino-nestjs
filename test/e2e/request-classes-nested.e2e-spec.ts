import { z } from 'zod';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { buildEnv } from '../helpers/make-controller';
import { ResourcePolicy } from '../../src/policies/resource-policy';
import {
  ResourceRequest,
  type ResourceRequestContext,
} from '../../src/requests/resource-request';

/**
 * Request classes inside `POST /nested` — plan §4.5 and test-matrix row 12.
 *
 * The nested envelope is deliberately NOT Rhino's: failures are a
 * `BadRequestException` (400) carrying `{ message, operationIndex, errors }`,
 * and an `authorize` denial is a `ForbiddenException`. Those shapes predate
 * this feature and must not shift.
 */

async function grab(promise: Promise<any>): Promise<any> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to reject, but it resolved');
}

const orgA = { id: 1, slug: 'acme' };
const orgB = { id: 2, slug: 'globex' };

function reqCtx(org: any, over: { routeGroup?: string | null; user?: any } = {}) {
  return {
    user: over.user ?? { id: 1, userRoles: [{ organizationId: org?.id, permissions: ['*'] }] },
    organization: org ?? undefined,
    __routeGroup: over.routeGroup,
  } as any;
}

// What each request class saw, for the threading assertions.
const seen: Array<{ action: string; routeGroup: any; record: any; input: any }> = [];

class PostStoreRequest extends ResourceRequest {
  override prepare(input: Record<string, any>) {
    return { ...input, title: String(input.title ?? '').trim() };
  }
  rules(ctx: ResourceRequestContext) {
    seen.push({
      action: ctx.action,
      routeGroup: ctx.routeGroup,
      record: ctx.record ? { ...ctx.record } : ctx.record,
      input: { ...ctx.input },
    });
    return z.object({ title: z.string().min(3) });
  }
}

class PostUpdateRequest extends ResourceRequest {
  override authorize(ctx: ResourceRequestContext) {
    return ctx.record?.locked !== true;
  }
  rules(ctx: ResourceRequestContext) {
    seen.push({
      action: ctx.action,
      routeGroup: ctx.routeGroup,
      record: ctx.record ? { ...ctx.record } : ctx.record,
      input: { ...ctx.input },
    });
    return z.object({ title: z.string().min(3).optional() });
  }
}

class CommentStoreRequest extends ResourceRequest {
  rules(ctx: ResourceRequestContext) {
    seen.push({
      action: ctx.action,
      routeGroup: ctx.routeGroup,
      record: ctx.record ? { ...ctx.record } : ctx.record,
      input: { ...ctx.input },
    });
    // `postId` is a $0.id reference resolved BEFORE validation in NestJS (the
    // documented per-stack difference), so a rule for it must exist or the
    // reference would be dropped from the write payload.
    return z.object({ postId: z.number().int(), body: z.string().min(1) });
  }
}

const cfg: any = {
  models: {
    posts: {
      model: 'post',
      belongsToOrganization: true,
      // Legacy schema that would reject everything — proof it never runs.
      validation: z.object({ legacyOnlyField: z.string() }),
      requests: { store: PostStoreRequest, update: PostUpdateRequest },
    },
    comments: {
      model: 'comment',
      requests: { store: CommentStoreRequest },
    },
    // A model left entirely on the legacy path, in the same config.
    tags: {
      model: 'tag',
      belongsToOrganization: true,
      validation: z.object({ label: z.string().min(2) }),
    },
    // INDIRECT tenancy: a task reaches its organization through a project.
    projects: { model: 'project', belongsToOrganization: true },
    tasks: {
      model: 'task',
      owner: 'project',
      requests: { store: PostStoreRequest, update: PostUpdateRequest },
    },
  },
};

beforeEach(() => {
  seen.length = 0;
});

describe('request classes — POST /nested (row 12)', () => {
  it('validates a create operation with the model\'s store request class', async () => {
    const env = buildEnv(cfg, { post: [] });
    const res: any = await env.controllers.nested.run(
      { operations: [{ model: 'posts', action: 'create', data: { title: '  Hello  ', junk: 1 } }] },
      reqCtx(orgA),
    );
    expect(res.data[0]).toMatchObject({ index: 0, model: 'posts', action: 'create' });
    // prepare() trimmed, and `junk` had no rule so it was never written.
    expect(res.data[0].data.title).toBe('Hello');
    expect(res.data[0].data.junk).toBeUndefined();
    // The framework-managed org field is still applied afterwards.
    expect(res.data[0].data.organizationId).toBe(1);
    expect(seen[0]).toMatchObject({ action: 'store', record: null });
  });

  it('validates an update operation with the model\'s update request class', async () => {
    const env = buildEnv(cfg, {
      post: [{ id: 11, title: 'original', organizationId: 1, locked: false }],
    });
    const res: any = await env.controllers.nested.run(
      { operations: [{ model: 'posts', action: 'update', id: 11, data: { title: 'renamed' } }] },
      reqCtx(orgA),
    );
    expect(res.data[0].data.title).toBe('renamed');
    expect(seen[0].action).toBe('update');
  });

  it('a request-class failure returns today\'s nested envelope and aborts the batch', async () => {
    const env = buildEnv(cfg, { post: [], comment: [] });
    const err = await grab(
      env.controllers.nested.run(
        {
          operations: [
            { model: 'posts', action: 'create', data: { title: 'fine title' } },
            { model: 'comments', action: 'create', data: { postId: '$0.id', body: '' } },
          ],
        },
        reqCtx(orgA),
      ),
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getStatus()).toBe(400);
    const body = err.getResponse() as any;
    expect(body.message).toBe('Validation failed');
    expect(body.operationIndex).toBe(1);
    expect(body.errors.body).toHaveLength(1);
    // The failure propagates OUT of the `$transaction` callback, which is what
    // makes the real client roll the whole batch back.
    // HARNESS TRAP: `createMockPrisma.$transaction` just calls the callback with
    // the same in-memory client, so it cannot undo the earlier write — the row
    // from operation 0 is still in `_data` here. Real rollback is covered by the
    // curl run against a live server, not by this mock.
    expect(env.client._data.comment ?? []).toHaveLength(0);
  });

  it('an authorize denial in a nested operation is a ForbiddenException, not a 422', async () => {
    const env = buildEnv(cfg, {
      post: [{ id: 11, title: 'locked one', organizationId: 1, locked: true }],
    });
    const err = await grab(
      env.controllers.nested.run(
        { operations: [{ model: 'posts', action: 'update', id: 11, data: { title: 'nope' } }] },
        reqCtx(orgA),
      ),
    );
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err.getResponse() as any).message).toBe('This action is unauthorized.');
    expect(env.client._data.post[0].title).toBe('locked one');
  });

  it('$N.id references are resolved before the request class sees the input and survive into the payload', async () => {
    const env = buildEnv(cfg, { post: [], comment: [] });
    const res: any = await env.controllers.nested.run(
      {
        operations: [
          { model: 'posts', action: 'create', data: { title: 'parent post' } },
          { model: 'comments', action: 'create', data: { postId: '$0.id', body: 'child' } },
        ],
      },
      reqCtx(orgA),
    );
    const postId = res.data[0].data.id;
    // No `$0.id` placeholder ever reaches a request class.
    const commentCtx = seen.find((s) => s.input.body === 'child')!;
    expect(commentCtx.input.postId).toBe(postId);
    expect(String(commentCtx.input.postId)).not.toContain('$');
    // and the resolved value is persisted.
    expect(res.data[1].data.postId).toBe(postId);
  });

  it('threads routeGroup from the request into every nested operation', async () => {
    const env = buildEnv(cfg, { post: [] });
    await env.controllers.nested.run(
      {
        operations: [
          { model: 'posts', action: 'create', data: { title: 'first post' } },
          { model: 'posts', action: 'create', data: { title: 'second post' } },
        ],
      },
      reqCtx(orgA, { routeGroup: 'admin' }),
    );
    expect(seen.map((s) => s.routeGroup)).toEqual(['admin', 'admin']);
  });

  it('routeGroup is null, never undefined, when the request carries none', async () => {
    const env = buildEnv(cfg, { post: [] });
    await env.controllers.nested.run(
      { operations: [{ model: 'posts', action: 'create', data: { title: 'no group' } }] },
      reqCtx(orgA),
    );
    expect(seen[0].routeGroup).toBeNull();
  });

  it('populates ctx.record on a nested update with the org-scoped pre-update row', async () => {
    const env = buildEnv(cfg, {
      post: [
        { id: 11, title: 'acme post', organizationId: 1, locked: false },
        { id: 12, title: 'globex post', organizationId: 2, locked: false },
      ],
    });
    await env.controllers.nested.run(
      { operations: [{ model: 'posts', action: 'update', id: 11, data: { title: 'acme renamed' } }] },
      reqCtx(orgA),
    );
    expect(seen[0].record).toMatchObject({ id: 11, title: 'acme post', organizationId: 1 });
  });

  it('ctx.record is null on a cross-tenant miss and the existing not-found error still wins', async () => {
    const env = buildEnv(cfg, {
      post: [{ id: 12, title: 'globex post', organizationId: 2, locked: false }],
    });
    const err = await grab(
      env.controllers.nested.run(
        { operations: [{ model: 'posts', action: 'update', id: 12, data: { title: 'stolen' } }] },
        reqCtx(orgA),
      ),
    );
    // The request class ran with record: null (it does not fail on null), and
    // the pre-existing "not found or cross-tenant" error is what surfaces —
    // the ordering of nested statuses must not shift (hazard H-7).
    expect(seen[0].record).toBeNull();
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err.getResponse() as any).message).toBe('Record not found or cross-tenant');
    expect(env.client._data.post[0].title).toBe('globex post');
  });

  it('the record lookup is skipped entirely for a model with no request class', async () => {
    const env = buildEnv(cfg, { tag: [{ id: 21, label: 'ops', organizationId: 1 }] });
    const findFirst = jest.spyOn(env.client.tag, 'findFirst');
    await env.controllers.nested.run(
      { operations: [{ model: 'tags', action: 'update', id: 21, data: { label: 'devops' } }] },
      reqCtx(orgA),
    );
    // One call only: the post-update re-read. No extra lookup is paid for.
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('a model with no request class keeps the legacy nested validation envelope', async () => {
    const env = buildEnv(cfg, { tag: [] });
    const err = await grab(
      env.controllers.nested.run(
        { operations: [{ model: 'tags', action: 'create', data: { label: 'x' } }] },
        reqCtx(orgA),
      ),
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      message: 'Validation failed',
      operationIndex: 0,
    });
    expect((err.getResponse() as any).errors.label).toBeDefined();
  });

  it('the legacy model schema never fires for a model that has a request class', async () => {
    const env = buildEnv(cfg, { post: [] });
    // posts.validation demands `legacyOnlyField`; the request class does not.
    const res: any = await env.controllers.nested.run(
      { operations: [{ model: 'posts', action: 'create', data: { title: 'legacy silent' } }] },
      reqCtx(orgA),
    );
    expect(res.data[0].data.title).toBe('legacy silent');
  });

  it('the policy forbidden-field gate still runs first inside nested', async () => {
    class NarrowPolicy extends ResourcePolicy {
      override permittedAttributesForCreate() {
        return ['title'];
      }
    }
    const env = buildEnv(
      { models: { posts: { ...cfg.models.posts, policy: NarrowPolicy } } } as any,
      { post: [] },
    );
    const err = await grab(
      env.controllers.nested.run(
        {
          operations: [
            { model: 'posts', action: 'create', data: { title: 'valid title', secret: 'x' } },
          ],
        },
        reqCtx(orgA),
      ),
    );
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      message: 'Validation failed',
      operationIndex: 0,
      errors: { _forbidden: ['secret'] },
    });
    // The class never ran, so it could not have laundered the denied field.
    expect(seen).toHaveLength(0);
  });

  it('cross-tenant: org B cannot update org A\'s row through the request-class path', async () => {
    const env = buildEnv(cfg, {
      post: [
        { id: 11, title: 'acme post', organizationId: 1, locked: false },
        { id: 12, title: 'globex post', organizationId: 2, locked: false },
      ],
    });
    const err = await grab(
      env.controllers.nested.run(
        { operations: [{ model: 'posts', action: 'update', id: 11, data: { title: 'stolen' } }] },
        reqCtx(orgB),
      ),
    );
    expect((err.getResponse() as any).message).toBe('Record not found or cross-tenant');
    // Non-vacuous: org B genuinely owns a row of its own, and it is untouched too.
    expect(env.client._data.post.map((p: any) => p.title)).toEqual([
      'acme post',
      'globex post',
    ]);
  });

  it('fails closed when a request class is registered but the service is missing', async () => {
    const { NestedService } = require('../../src/services/nested.service');
    const env = buildEnv(cfg, { post: [] });
    const bare = new NestedService(env.prisma, env.config, env.validator, undefined);
    await expect(
      bare.execute([{ model: 'posts', action: 'create', data: { title: 'x' } }], {
        user: {},
        organization: orgA,
      }),
    ).rejects.toThrow(/RequestClassService is not available/);
  });

  // -------------------------------------------------------------------
  // Indirect tenancy inside /nested — the org filter must follow the owner
  // chain, not just `organizationId`.
  // -------------------------------------------------------------------
  describe('owner-chained models (task → project → organization)', () => {
    const rows = () => ({
      project: [
        { id: 51, title: 'acme project', organizationId: 1 },
        { id: 52, title: 'globex project', organizationId: 2 },
      ],
      task: [
        { id: 61, title: 'acme task', projectId: 51, locked: false },
        { id: 62, title: 'globex task', projectId: 52, locked: false },
      ],
    });

    it('org B cannot update org A\'s indirectly-owned row', async () => {
      // LIBRARY BUG found against the live server: nested only scoped models
      // with their own `organizationId`, so globex could rename an acme task
      // through POST /nested and got a 201 back.
      const env = buildEnv(cfg, rows());
      const err = await grab(
        env.controllers.nested.run(
          { operations: [{ model: 'tasks', action: 'update', id: 61, data: { title: 'stolen row' } }] },
          reqCtx(orgB),
        ),
      );
      expect((err.getResponse() as any).message).toBe('Record not found or cross-tenant');
      // Non-vacuous: both orgs own a row and neither moved.
      expect(env.client._data.task.map((t: any) => t.title)).toEqual([
        'acme task',
        'globex task',
      ]);
    });

    it('org B CAN still update its own indirectly-owned row', async () => {
      const env = buildEnv(cfg, rows());
      const res: any = await env.controllers.nested.run(
        { operations: [{ model: 'tasks', action: 'update', id: 62, data: { title: 'globex renamed' } }] },
        reqCtx(orgB),
      );
      expect(res.data[0].data.title).toBe('globex renamed');
      expect(env.client._data.task.find((t: any) => t.id === 61).title).toBe('acme task');
    });

    it('org B cannot delete org A\'s indirectly-owned row', async () => {
      const env = buildEnv(cfg, rows());
      const err = await grab(
        env.controllers.nested.run(
          { operations: [{ model: 'tasks', action: 'delete', id: 61 }] },
          reqCtx(orgB),
        ),
      );
      expect((err.getResponse() as any).message).toBe('Record not found or cross-tenant');
      expect(env.client._data.task).toHaveLength(2);
    });

    it('ctx.record for a cross-org nested update is null, never the other org\'s row', async () => {
      const env = buildEnv(cfg, rows());
      await grab(
        env.controllers.nested.run(
          { operations: [{ model: 'tasks', action: 'update', id: 61, data: { title: 'stolen row' } }] },
          reqCtx(orgB),
        ),
      );
      expect(seen[0].record).toBeNull();
    });
  });
});
