import { z } from 'zod';
import { buildEnv } from '../helpers/make-controller';
import { ResourcePolicy } from '../../src/policies/resource-policy';
import { ResourcePolicyGuard } from '../../src/guards/resource-policy.guard';
import { RhinoConfigService, normalizeConfig } from '../../src/rhino.config';
import { RhinoException } from '../../src/errors/rhino-exception';
import {
  ResourceRequest,
  type ResourceRequestContext,
} from '../../src/requests/resource-request';

/**
 * Request classes (4.10.0) over the GlobalController — the store/update wire
 * contract from PLAN-request-validation.md §4.
 *
 * The fixture is TaskFlow-shaped on purpose: `projects` is the org-scoped root
 * and carries the LEGACY model-level schema (so the fallback path stays
 * exercised), `tasks` hangs off a project (`owner: 'project'` — INDIRECT
 * tenancy, the historically leaky shape) and carries the request classes, and
 * `comments` hangs off a task so the tenant-FK check has a two-hop chain to
 * walk.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Capture a rejection so status AND body can both be asserted. */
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

function reqCtx(
  org: any | null,
  over: { perms?: string[]; user?: any; routeGroup?: string | null } = {},
) {
  return {
    user: over.user ?? {
      id: 1,
      email: 'member@acme.test',
      userRoles: [{ organizationId: org?.id ?? null, permissions: over.perms ?? ['*'] }],
    },
    organization: org ?? undefined,
    __routeGroup: over.routeGroup,
  } as any;
}

const adminUser = {
  id: 7,
  email: 'admin@acme.test',
  isAdmin: true,
  userRoles: [{ organizationId: 1, permissions: ['*'] }],
};

// ---------------------------------------------------------------------------
// Request classes under test
// ---------------------------------------------------------------------------

/** Records what `prepare` saw, so row 6 can assert it never ran. */
const prepareCalls: Array<Record<string, any>> = [];

class TaskStoreRequest extends ResourceRequest {
  override prepare(input: Record<string, any>) {
    prepareCalls.push(input);
    return {
      ...input,
      title: String(input.title ?? '').trim(),
      // Covered by a rule below → persisted.
      slug: String(input.title ?? '').trim().toLowerCase().replace(/\s+/g, '-'),
      // NOT covered by any rule → must be dropped (Recommendation B).
      serverNote: 'set by prepare',
    };
  }

  rules(ctx: ResourceRequestContext) {
    return z.object({
      title: z.string().min(1).max(255),
      slug: z.string(),
      projectId: z.number().int(),
      status: z.enum(['todo', 'in_progress', 'done']).optional(),
      // Row 9 — the role branch lives INSIDE the class, not in a role-keyed map.
      priority: ctx.user?.isAdmin
        ? z.enum(['low', 'normal', 'critical']).optional()
        : z.enum(['low', 'normal']).optional(),
    });
  }
}

class TaskUpdateRequest extends ResourceRequest {
  override authorize(ctx: ResourceRequestContext) {
    // Row 3 — a narrower gate than the policy's update?; a locked task is frozen.
    return ctx.record?.status !== 'archived';
  }

  rules(ctx: ResourceRequestContext) {
    // Row 7 — the rule reads the PRE-UPDATE record: a started task may never go
    // back to 'todo'.
    const started = ctx.record?.status && ctx.record.status !== 'todo';
    return z.object({
      title: z.string().min(1).optional(),
      status: started
        ? z.enum(['in_progress', 'done']).optional()
        : z.enum(['todo', 'in_progress', 'done']).optional(),
      // `estimatedHours` is deliberately absent — the policy permits it, but a
      // field with no rule is never written (row 2).
    });
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

class OpenPolicy extends ResourcePolicy {}

const cfg: any = {
  models: {
    projects: {
      model: 'project',
      policy: OpenPolicy,
      belongsToOrganization: true,
      // LEGACY path, untouched by this feature.
      validation: z.object({ name: z.string().min(1) }),
      paginationEnabled: false,
    },
    tasks: {
      model: 'task',
      policy: OpenPolicy,
      owner: 'project',
      fkConstraints: [{ field: 'projectId', model: 'project' }],
      // Row 14 — a legacy schema that would REJECT every payload the request
      // class accepts. If it ever fires, these tests go red.
      validation: z.object({ legacyOnlyField: z.string() }),
      requests: { store: TaskStoreRequest, update: TaskUpdateRequest },
      paginationEnabled: false,
    },
    comments: {
      model: 'comment',
      policy: OpenPolicy,
      owner: 'task',
      // Two-hop chain: comment → task → project → organization.
      fkConstraints: [{ field: 'taskId', model: 'task' }],
      requests: { store: CommentStoreRequest() },
      paginationEnabled: false,
    },
  },
};

/** Declared as a factory so the class can be defined after `cfg` reads nicely. */
function CommentStoreRequest(): any {
  return class extends ResourceRequest {
    rules() {
      return z.object({ body: z.string().min(1), taskId: z.number().int() });
    }
  };
}

/**
 * HARNESS TRAP: `createMockPrisma`'s autoincrement starts at 1 and does not
 * look at the seeded rows, so a freshly created record would collide with a
 * seeded `id: 1`. Seed ids therefore start well above the counter.
 */
const ACME_PROJECT = 201;
const GLOBEX_PROJECT = 202;
const ACME_STARTED = 101; // status in_progress
const GLOBEX_TASK = 102;
const ACME_ARCHIVED = 103;
const ACME_FRESH = 104; // status todo, estimatedHours 0

function seed() {
  return {
    project: [
      { id: ACME_PROJECT, name: 'acme-proj', organizationId: 1 },
      { id: GLOBEX_PROJECT, name: 'globex-proj', organizationId: 2 },
    ],
    task: [
      { id: ACME_STARTED, title: 'acme task', slug: 'acme-task', projectId: ACME_PROJECT, status: 'in_progress', estimatedHours: 3 },
      { id: GLOBEX_TASK, title: 'globex task', slug: 'globex-task', projectId: GLOBEX_PROJECT, status: 'todo', estimatedHours: 9 },
      { id: ACME_ARCHIVED, title: 'archived', slug: 'archived', projectId: ACME_PROJECT, status: 'archived', estimatedHours: 1 },
      { id: ACME_FRESH, title: 'fresh', slug: 'fresh', projectId: ACME_PROJECT, status: 'todo', estimatedHours: 0 },
    ],
    comment: [],
  };
}

beforeEach(() => {
  prepareCalls.length = 0;
});

describe('request classes — GlobalController store/update', () => {
  // -------------------------------------------------------------------
  // Row 1 — store happy path
  // -------------------------------------------------------------------
  it('row 1: store persists only rule-covered fields and drops the rest', async () => {
    const env = buildEnv(cfg, seed());
    const res: any = await env.controllers.global.store(
      'tasks',
      {
        title: '  Write the spec  ',
        projectId: ACME_PROJECT,
        status: 'todo',
        // Undeclared in the schema: the policy allows '*', so the forbidden-field
        // gate passes and the request class is the only filter left.
        sneaky: 'drop me',
      },
      reqCtx(orgA),
    );

    expect(res).toMatchObject({
      title: 'Write the spec', // prepare() trimmed it (row 5)
      slug: 'write-the-spec', // prepare() added it AND a rule covers it (row 5)
      projectId: ACME_PROJECT,
      status: 'todo',
    });
    const row = env.client._data.task.find((t: any) => t.id === res.id);
    expect(row.sneaky).toBeUndefined();
    expect(row.serverNote).toBeUndefined(); // prepare() added it, no rule → dropped
    expect(Object.keys(row).sort()).toEqual(['id', 'projectId', 'slug', 'status', 'title']);
  });

  // -------------------------------------------------------------------
  // Row 2 — update happy path + the fail-closed drop
  // -------------------------------------------------------------------
  it('row 2: update writes rule-covered fields and leaves an unruled, policy-permitted field untouched', async () => {
    const env = buildEnv(cfg, seed());
    const res: any = await env.controllers.global.update(
      'tasks',
      String(ACME_FRESH),
      { title: 'renamed', estimatedHours: 999 },
      reqCtx(orgA),
    );

    expect(res.title).toBe('renamed');
    // The policy permits '*', so estimatedHours passed the forbidden gate — but
    // TaskUpdateRequest declares no rule for it, so it is never written.
    expect(res.estimatedHours).toBe(0);
    expect(env.client._data.task.find((t: any) => t.id === ACME_FRESH).estimatedHours).toBe(0);
  });

  // -------------------------------------------------------------------
  // Row 3 — authorize ⇒ false, indistinguishable from a policy denial
  // -------------------------------------------------------------------
  it('row 3: authorize false is a 403 whose body is byte-identical to a policy denial', async () => {
    const env = buildEnv(cfg, seed());
    const err = await grab(
      env.controllers.global.update('tasks', String(ACME_ARCHIVED), { title: 'x' }, reqCtx(orgA)),
    );
    expect(err).toBeInstanceOf(RhinoException);
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toEqual({
      code: 'FORBIDDEN',
      message: 'This action is unauthorized.',
    });

    // The information-leak guarantee: the SAME body the real policy guard
    // produces when it denies `update` on this very resource.
    class DenyAll extends ResourcePolicy {
      override update() {
        return false;
      }
    }
    const guard = new ResourcePolicyGuard(
      new RhinoConfigService(
        normalizeConfig({ models: { tasks: { model: 'task', policy: DenyAll } } } as any),
      ),
    );
    let guardErr: any;
    try {
      guard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            method: 'PUT',
            url: '/api/acme/tasks/103',
            params: { modelSlug: 'tasks', id: '103' },
            user: reqCtx(orgA).user,
            organization: orgA,
          }),
        }),
      } as any);
    } catch (e) {
      guardErr = e;
    }
    expect(guardErr.getStatus()).toBe(403);
    expect(err.getResponse()).toEqual(guardErr.getResponse());
  });

  it('row 3: an async authorize is awaited', async () => {
    class AsyncDeny extends ResourceRequest {
      override async authorize() {
        return false;
      }
      rules() {
        return z.object({ title: z.string() });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: AsyncDeny } } } } as any,
      seed(),
    );
    const err = await grab(env.controllers.global.store('tasks', { title: 'x' }, reqCtx(orgA)));
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toEqual({
      code: 'FORBIDDEN',
      message: 'This action is unauthorized.',
    });
  });

  // -------------------------------------------------------------------
  // Row 4 — rules fail
  // -------------------------------------------------------------------
  it('row 4: rule failures are 422 with the {field: [message]} envelope', async () => {
    const env = buildEnv(cfg, seed());
    const err = await grab(
      env.controllers.global.store('tasks', { title: '', projectId: 'nope' }, reqCtx(orgA)),
    );
    expect(err).toBeInstanceOf(RhinoException);
    expect(err.getStatus()).toBe(422);
    const body = err.getResponse() as any;
    expect(body.code).toBe('VALIDATION_FAILED');
    expect(body.message).toBe('Validation failed');
    expect(Object.keys(body.details.errors).sort()).toEqual(['projectId', 'title']);
    expect(Array.isArray(body.details.errors.title)).toBe(true);
    expect(body.details.errors.title).toHaveLength(1);
    expect(typeof body.details.errors.title[0]).toBe('string');
    // Nothing was written.
    expect(env.client._data.task).toHaveLength(4);
  });

  it('row 4: a rules() failure on update leaves the row untouched', async () => {
    const env = buildEnv(cfg, seed());
    const err = await grab(
      env.controllers.global.update('tasks', String(ACME_FRESH), { title: '' }, reqCtx(orgA)),
    );
    expect(err.getStatus()).toBe(422);
    expect(env.client._data.task.find((t: any) => t.id === ACME_FRESH).title).toBe('fresh');
  });

  it('row 4: an async rules() is awaited', async () => {
    class AsyncRules extends ResourceRequest {
      async rules() {
        return z.object({ title: z.string().min(3) });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: AsyncRules } } } } as any,
      { task: [] },
    );
    const ok: any = await env.controllers.global.store('tasks', { title: 'abc' }, reqCtx(orgA));
    expect(ok.title).toBe('abc');
    const err = await grab(env.controllers.global.store('tasks', { title: 'ab' }, reqCtx(orgA)));
    expect(err.getStatus()).toBe(422);
  });

  // -------------------------------------------------------------------
  // Row 5 — prepare()
  // -------------------------------------------------------------------
  it('row 5: prepare normalizes, adds a covered field, and its uncovered field is dropped', async () => {
    const env = buildEnv(cfg, seed());
    const res: any = await env.controllers.global.store(
      'tasks',
      { title: '   Spaced Out   ', projectId: ACME_PROJECT },
      reqCtx(orgA),
    );
    expect(res.title).toBe('Spaced Out');
    expect(res.slug).toBe('spaced-out');
    expect(res.serverNote).toBeUndefined();
    expect(prepareCalls).toHaveLength(1);
  });

  it('row 5: a non-object prepare() return leaves the input unchanged', async () => {
    class BadPrepare extends ResourceRequest {
      override prepare() {
        return null as any;
      }
      rules() {
        return z.object({ title: z.string() });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: BadPrepare } } } } as any,
      { task: [] },
    );
    const res: any = await env.controllers.global.store('tasks', { title: 'kept' }, reqCtx(orgA));
    expect(res.title).toBe('kept');
  });

  // -------------------------------------------------------------------
  // Row 6 — prepare() cannot smuggle a forbidden field
  // -------------------------------------------------------------------
  it('row 6: the forbidden-field 403 fires BEFORE prepare runs', async () => {
    class NarrowPolicy extends ResourcePolicy {
      override permittedAttributesForCreate() {
        return ['title', 'projectId'];
      }
    }
    const env = buildEnv(
      {
        models: {
          tasks: { ...cfg.models.tasks, policy: NarrowPolicy },
        },
      } as any,
      seed(),
    );
    const err = await grab(
      env.controllers.global.store(
        'tasks',
        { title: 'x', projectId: ACME_PROJECT, status: 'done' },
        reqCtx(orgA),
      ),
    );
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toEqual({
      code: 'FORBIDDEN_FIELDS',
      message: 'Request contains fields not allowed for your role',
      details: { fields: ['status'] },
    });
    // The whole point of ordering the gate first: prepare() never saw the input,
    // so it cannot launder a denied field into a permitted key.
    expect(prepareCalls).toHaveLength(0);
  });

  it('row 6: the forbidden-field gate also fires before prepare on update', async () => {
    const seen: any[] = [];
    class SpyPrepare extends ResourceRequest {
      override prepare(input: Record<string, any>) {
        seen.push(input);
        return input;
      }
      rules() {
        return z.object({ title: z.string() });
      }
    }
    class NarrowUpdate extends ResourcePolicy {
      override permittedAttributesForUpdate() {
        return ['title'];
      }
    }
    const env = buildEnv(
      {
        models: {
          tasks: {
            model: 'task',
            policy: NarrowUpdate,
            owner: 'project',
            requests: { update: SpyPrepare },
          },
          projects: { model: 'project', belongsToOrganization: true },
        },
      } as any,
      seed(),
    );
    const err = await grab(
      env.controllers.global.update('tasks', String(ACME_FRESH), { title: 'x', status: 'done' }, reqCtx(orgA)),
    );
    expect(err.getStatus()).toBe(403);
    expect(err.code).toBe('FORBIDDEN_FIELDS');
    expect(seen).toHaveLength(0);
  });

  // -------------------------------------------------------------------
  // Row 7 — record-dependent rules, with the PRE-UPDATE state
  // -------------------------------------------------------------------
  it('row 7: a rule reading ctx.record sees the pre-update state and rejects a backwards move', async () => {
    const env = buildEnv(cfg, seed());
    // Task 1 is already in_progress → 'todo' is not an allowed target.
    const err = await grab(
      env.controllers.global.update('tasks', String(ACME_STARTED), { status: 'todo' }, reqCtx(orgA)),
    );
    expect(err.getStatus()).toBe(422);
    expect((err.getResponse() as any).details.errors.status).toBeDefined();
    expect(env.client._data.task.find((t: any) => t.id === ACME_STARTED).status).toBe('in_progress');

    // Forward is fine.
    const ok: any = await env.controllers.global.update(
      'tasks',
      String(ACME_STARTED),
      { status: 'done' },
      reqCtx(orgA),
    );
    expect(ok.status).toBe('done');
  });

  it('row 7: the same transition IS allowed on a task still in todo', async () => {
    const env = buildEnv(cfg, seed());
    const ok: any = await env.controllers.global.update(
      'tasks',
      String(ACME_FRESH),
      { status: 'todo' },
      reqCtx(orgA),
    );
    expect(ok.status).toBe('todo');
  });

  it('row 7: ctx.record is null on store and the org-scoped row on update', async () => {
    const seen: Array<{ action: string; record: any }> = [];
    class Spy extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        // HARNESS TRAP: the mock Prisma returns the LIVE row object, which the
        // subsequent update mutates in place. Snapshot it here so the assertion
        // sees the pre-update state the request class actually received.
        seen.push({ action: ctx.action, record: ctx.record ? { ...ctx.record } : ctx.record });
        return z.object({ title: z.string().optional() });
      }
    }
    const env = buildEnv(
      {
        models: {
          tasks: { model: 'task', owner: 'project', requests: { store: Spy, update: Spy } },
          projects: { model: 'project', belongsToOrganization: true },
        },
      } as any,
      seed(),
    );
    await env.controllers.global.store('tasks', { title: 'a' }, reqCtx(orgA));
    await env.controllers.global.update('tasks', String(ACME_STARTED), { title: 'b' }, reqCtx(orgA));
    expect(seen[0].action).toBe('store');
    expect(seen[0].record).toBeNull();
    expect(seen[1].action).toBe('update');
    expect(seen[1].record).toMatchObject({
      id: ACME_STARTED,
      status: 'in_progress',
      title: 'acme task',
    });
  });

  // -------------------------------------------------------------------
  // Row 8 — route-group-dependent rules
  // -------------------------------------------------------------------
  it('row 8: ctx.routeGroup is the matched route group and rules may branch on it', async () => {
    const groups: Array<string | null> = [];
    class GroupAware extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        groups.push(ctx.routeGroup ?? null);
        return ctx.routeGroup === 'admin'
          ? z.object({ title: z.string(), reference: z.string().min(1) })
          : z.object({ title: z.string() });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: GroupAware } } } } as any,
      { task: [] },
    );

    // default group: `reference` is not required, and is dropped (no rule).
    const ok: any = await env.controllers.global.store(
      'tasks',
      { title: 'x' },
      reqCtx(orgA, { routeGroup: 'default' }),
    );
    expect(ok.title).toBe('x');

    // admin group: the same model now requires `reference`.
    const err = await grab(
      env.controllers.global.store('tasks', { title: 'x' }, reqCtx(orgA, { routeGroup: 'admin' })),
    );
    expect(err.getStatus()).toBe(422);
    expect((err.getResponse() as any).details.errors.reference).toBeDefined();

    const ok2: any = await env.controllers.global.store(
      'tasks',
      { title: 'x', reference: 'REF-1' },
      reqCtx(orgA, { routeGroup: 'admin' }),
    );
    expect(ok2.reference).toBe('REF-1');
    expect(groups).toEqual(['default', 'admin', 'admin']);
  });

  it('row 8: routeGroup is null (never undefined) when the request carries none', async () => {
    const seen: Array<string | null | undefined> = [];
    class Spy extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        seen.push(ctx.routeGroup);
        return z.object({ title: z.string() });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: Spy } } } } as any,
      { task: [] },
    );
    await env.controllers.global.store('tasks', { title: 'x' }, { user: {}, organization: undefined } as any);
    expect(seen).toEqual([null]);
  });

  // -------------------------------------------------------------------
  // Row 9 — user/role-dependent rules
  // -------------------------------------------------------------------
  it('row 9: one class serves two roles — admin may set a value the member may not', async () => {
    const env = buildEnv(cfg, seed());
    const err = await grab(
      env.controllers.global.store(
        'tasks',
        { title: 'x', projectId: ACME_PROJECT, priority: 'critical' },
        reqCtx(orgA),
      ),
    );
    expect(err.getStatus()).toBe(422);
    expect((err.getResponse() as any).details.errors.priority).toBeDefined();

    const ok: any = await env.controllers.global.store(
      'tasks',
      { title: 'x', projectId: ACME_PROJECT, priority: 'critical' },
      reqCtx(orgA, { user: adminUser }),
    );
    expect(ok.priority).toBe('critical');
  });

  it('row 9: ctx.user is the authenticated user', async () => {
    const seen: any[] = [];
    class Spy extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        seen.push(ctx.user);
        return z.object({});
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: Spy } } } } as any,
      { task: [] },
    );
    await env.controllers.global.store('tasks', {}, reqCtx(orgA, { user: adminUser }));
    expect(seen[0]).toMatchObject({ id: 7, email: 'admin@acme.test' });
  });

  // -------------------------------------------------------------------
  // Row 10 — organization in context
  // -------------------------------------------------------------------
  it('row 10: ctx.organization is the tenant in a tenant group and undefined without one', async () => {
    const seen: any[] = [];
    class Spy extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        seen.push(ctx.organization);
        return z.object({ title: z.string() });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: Spy } } } } as any,
      { task: [] },
    );
    await env.controllers.global.store('tasks', { title: 'a' }, reqCtx(orgA));
    // Non-tenant route group / single-tenant app: no organization at all.
    await env.controllers.global.store('tasks', { title: 'b' }, reqCtx(null));
    expect(seen[0]).toEqual(orgA);
    expect(seen[1]).toBeUndefined();
  });

  it('row 10: with no organization the framework strips nothing and applies no scoping', async () => {
    const seen: any[] = [];
    class Spy extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        seen.push(ctx.input);
        return z.object({ title: z.string(), organizationId: z.number().optional() });
      }
    }
    const env = buildEnv(
      { models: { tasks: { model: 'task', requests: { store: Spy } } } } as any,
      { task: [] },
    );
    const res: any = await env.controllers.global.store(
      'tasks',
      { title: 'a', organizationId: 42 },
      reqCtx(null),
    );
    // Single-tenant: organizationId is just an ordinary column.
    expect(seen[0].organizationId).toBe(42);
    expect(res.organizationId).toBe(42);
  });

  // -------------------------------------------------------------------
  // Row 11 — tenant FK scoping on the request-class path
  // -------------------------------------------------------------------
  it('row 11 (direct): an FK to the caller\'s own org passes, another org\'s is 422 CROSS_TENANT', async () => {
    const env = buildEnv(cfg, seed());
    const ok: any = await env.controllers.global.store(
      'tasks',
      { title: 'mine', projectId: ACME_PROJECT },
      reqCtx(orgA),
    );
    expect(ok.projectId).toBe(ACME_PROJECT);

    const err = await grab(
      env.controllers.global.store('tasks', { title: 'theirs', projectId: GLOBEX_PROJECT }, reqCtx(orgA)),
    );
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toEqual({
      code: 'CROSS_TENANT',
      message: 'Referenced record not in current organization',
      details: { errors: { projectId: ['referenced record not found in this organization'] } },
    });
    // Nothing persisted — the FK check runs before the write.
    expect(env.client._data.task.filter((t: any) => t.title === 'theirs')).toHaveLength(0);
  });

  it('row 11 (indirect, two hops): comment → task → project → organization is scoped', async () => {
    const env = buildEnv(cfg, seed());
    // Task 1 belongs to acme's project, task 2 to globex's. Neither task row has
    // an organizationId column — only the chain walk can tell them apart.
    const ok: any = await env.controllers.global.store(
      'comments',
      { body: 'hi', taskId: ACME_STARTED },
      reqCtx(orgA),
    );
    expect(ok.taskId).toBe(ACME_STARTED);

    const err = await grab(
      env.controllers.global.store('comments', { body: 'leak?', taskId: GLOBEX_TASK }, reqCtx(orgA)),
    );
    expect(err.getStatus()).toBe(422);
    expect((err.getResponse() as any).code).toBe('CROSS_TENANT');
    expect((err.getResponse() as any).details.errors.taskId).toEqual([
      'referenced record not found in this organization',
    ]);
    expect(env.client._data.comment).toHaveLength(1);
  });

  it('row 11 (indirect, reversed): org B may reach its own task and not org A\'s', async () => {
    const env = buildEnv(cfg, seed());
    const ok: any = await env.controllers.global.store(
      'comments',
      { body: 'globex comment', taskId: GLOBEX_TASK },
      reqCtx(orgB),
    );
    expect(ok.taskId).toBe(GLOBEX_TASK);
    const err = await grab(
      env.controllers.global.store('comments', { body: 'nope', taskId: ACME_STARTED }, reqCtx(orgB)),
    );
    expect((err.getResponse() as any).code).toBe('CROSS_TENANT');
  });

  it('row 11: organizationId is stripped before the request class ever sees it', async () => {
    const seen: any[] = [];
    class Spy extends ResourceRequest {
      rules(ctx: ResourceRequestContext) {
        seen.push(ctx.input);
        return z.object({ name: z.string(), organizationId: z.number().optional() });
      }
    }
    const env = buildEnv(
      {
        models: {
          projects: { model: 'project', belongsToOrganization: true, requests: { store: Spy } },
        },
      } as any,
      { project: [] },
    );
    const res: any = await env.controllers.global.store(
      'projects',
      { name: 'p', organizationId: 999 },
      reqCtx(orgA),
    );
    expect(seen[0].organizationId).toBeUndefined();
    // Step 7: the framework value always wins.
    expect(res.organizationId).toBe(1);
  });

  // -------------------------------------------------------------------
  // Row 13 — the legacy path is untouched
  // -------------------------------------------------------------------
  it('row 13: a model with no request class keeps the model-level schema path exactly', async () => {
    const env = buildEnv(cfg, seed());
    const ok: any = await env.controllers.global.store('projects', { name: 'new' }, reqCtx(orgA));
    expect(ok).toMatchObject({ name: 'new', organizationId: 1 });

    const err = await grab(env.controllers.global.store('projects', { name: '' }, reqCtx(orgA)));
    expect(err.getStatus()).toBe(422);
    expect((err.getResponse() as any).code).toBe('VALIDATION_FAILED');
  });

  it('row 13: a role-keyed legacy validationStore still resolves by role', async () => {
    const legacyCfg: any = {
      models: {
        notes: {
          model: 'note',
          belongsToOrganization: true,
          validationStore: {
            admin: z.object({ body: z.string(), pinned: z.boolean().optional() }),
            '*': z.object({ body: z.string().max(5) }),
          },
          paginationEnabled: false,
        },
      },
    };
    const env = buildEnv(legacyCfg, { note: [] });
    const member = {
      user: { id: 1, userRoles: [{ organizationId: 1, roleSlug: 'member', permissions: ['*'] }] },
      organization: orgA,
    } as any;
    const admin = {
      user: { id: 2, userRoles: [{ organizationId: 1, roleSlug: 'admin', permissions: ['*'] }] },
      organization: orgA,
    } as any;

    const err = await grab(env.controllers.global.store('notes', { body: 'too long' }, member));
    expect(err.getStatus()).toBe(422);
    const ok: any = await env.controllers.global.store(
      'notes',
      { body: 'this is long but admin', pinned: true },
      admin,
    );
    expect(ok.pinned).toBe(true);
  });

  // -------------------------------------------------------------------
  // Row 14 — precedence when both exist
  // -------------------------------------------------------------------
  it('row 14: the request class wins and the model-level schema never fires', async () => {
    const env = buildEnv(cfg, seed());
    // `tasks` declares validation: z.object({ legacyOnlyField: z.string() }).
    // If it ran, every store here would 422 on a missing legacyOnlyField.
    const ok: any = await env.controllers.global.store(
      'tasks',
      { title: 'no legacy field in sight', projectId: ACME_PROJECT },
      reqCtx(orgA),
    );
    expect(ok.title).toBe('no legacy field in sight');
    expect(ok.legacyOnlyField).toBeUndefined();
  });

  // -------------------------------------------------------------------
  // Row 15 — partial precedence (store-only registration)
  // -------------------------------------------------------------------
  it('row 15: registering only `store` leaves update on the 4.9.0 path', async () => {
    class StoreOnly extends ResourceRequest {
      rules() {
        return z.object({ title: z.string().min(10) });
      }
    }
    const partialCfg: any = {
      models: {
        tasks: {
          model: 'task',
          owner: 'project',
          requests: { store: StoreOnly },
          validationUpdate: z.object({ title: z.string().min(1), status: z.string().optional() }),
          paginationEnabled: false,
        },
        projects: { model: 'project', belongsToOrganization: true },
      },
    };
    const env = buildEnv(partialCfg, seed());

    // store → request class (min 10)
    const err = await grab(env.controllers.global.store('tasks', { title: 'short' }, reqCtx(orgA)));
    expect(err.getStatus()).toBe(422);

    // update → legacy schema: 'ab' passes min(1), and the legacy path's partial
    // narrowing applies, which the request-class path deliberately does not do.
    const ok: any = await env.controllers.global.update(
      'tasks',
      String(ACME_FRESH),
      { title: 'ab' },
      reqCtx(orgA),
    );
    expect(ok.title).toBe('ab');
  });

  it('row 15: registering only `update` leaves store on the 4.9.0 path', async () => {
    class UpdateOnly extends ResourceRequest {
      rules() {
        return z.object({ title: z.string().min(10) });
      }
    }
    const env = buildEnv(
      {
        models: {
          tasks: {
            model: 'task',
            owner: 'project',
            requests: { update: UpdateOnly },
            validation: z.object({ title: z.string().min(1) }),
            paginationEnabled: false,
          },
          projects: { model: 'project', belongsToOrganization: true },
        },
      } as any,
      seed(),
    );
    const ok: any = await env.controllers.global.store('tasks', { title: 'ok' }, reqCtx(orgA));
    expect(ok.title).toBe('ok');
    const err = await grab(env.controllers.global.update('tasks', String(ACME_FRESH), { title: 'ok' }, reqCtx(orgA)));
    expect(err.getStatus()).toBe(422);
  });

  // -------------------------------------------------------------------
  // Empty write payload on update — the fail-closed drop must not 404
  // -------------------------------------------------------------------
  it('update whose payload is emptied by the drop rule returns 200 with the row unchanged', async () => {
    // LIBRARY BUG found by the rhino-examples curl run: `{"estimatedHours":99}`
    // is a field TaskUpdateRequest declares no rule for, so the write payload
    // is `{}`. Prisma reports `count: 0` for an updateMany with empty `data`,
    // which `ResourceService.update` used to read as "row not found" → a bogus
    // 404 for a record that exists.
    const env = buildEnv(cfg, seed());
    const res: any = await env.controllers.global.update(
      'tasks',
      String(ACME_FRESH),
      { estimatedHours: 999 },
      reqCtx(orgA),
    );
    expect(res.id).toBe(ACME_FRESH);
    expect(res.title).toBe('fresh');
    expect(res.estimatedHours).toBe(0);
  });

  it('an empty payload still 404s for a row in another organization', async () => {
    const env = buildEnv(cfg, seed());
    const err = await grab(
      env.controllers.global.update(
        'tasks',
        String(GLOBEX_TASK),
        { estimatedHours: 999 },
        reqCtx(orgA),
      ),
    );
    expect(err.getStatus()).toBe(404);
  });

  // -------------------------------------------------------------------
  // Row 20 — cross-tenant end-to-end on the new path
  // -------------------------------------------------------------------
  it('row 20: a row created by org A through a request class is invisible to org B', async () => {
    const env = buildEnv(cfg, seed());
    const created: any = await env.controllers.global.store(
      'tasks',
      { title: 'acme only', projectId: ACME_PROJECT },
      reqCtx(orgA),
    );

    // Non-vacuous: BOTH orgs own rows, and the counts differ.
    const aList: any = await env.controllers.global.index('tasks', {}, reqCtx(orgA));
    const bList: any = await env.controllers.global.index('tasks', {}, reqCtx(orgB));
    expect(aList.data.map((r: any) => r.id).sort()).toEqual(
      [ACME_STARTED, ACME_ARCHIVED, ACME_FRESH, created.id].sort(),
    );
    expect(bList.data.map((r: any) => r.id)).toEqual([GLOBEX_TASK]);
    expect(aList.data).toHaveLength(4);
    expect(bList.data).toHaveLength(1);

    // Per-row path: org B cannot read or update org A's new row.
    const showErr = await grab(
      env.controllers.global.show('tasks', String(created.id), {} as any, reqCtx(orgB)),
    );
    expect(showErr.getStatus()).toBe(404);
    const updErr = await grab(
      env.controllers.global.update('tasks', String(created.id), { title: 'stolen' }, reqCtx(orgB)),
    );
    expect(updErr.getStatus()).toBe(404);
    expect(env.client._data.task.find((t: any) => t.id === created.id).title).toBe('acme only');
  });

  it('row 20: the 404 for a cross-org update wins over the request class', async () => {
    const ran: string[] = [];
    class Spy extends ResourceRequest {
      rules() {
        ran.push('rules');
        return z.object({ title: z.string() });
      }
    }
    const env = buildEnv(
      {
        models: {
          tasks: { model: 'task', owner: 'project', requests: { update: Spy } },
          projects: { model: 'project', belongsToOrganization: true },
        },
      } as any,
      seed(),
    );
    // Task 2 is globex's; acme must get a 404 without the request class running.
    const err = await grab(
      env.controllers.global.update('tasks', String(GLOBEX_TASK), { title: 'x' }, reqCtx(orgA)),
    );
    expect(err.getStatus()).toBe(404);
    expect(ran).toHaveLength(0);
  });

  // -------------------------------------------------------------------
  // Edge inputs (§4.6)
  // -------------------------------------------------------------------
  it('edge: an empty schema drops everything and persists only framework fields', async () => {
    class EmptyRules extends ResourceRequest {
      rules() {
        return z.object({});
      }
    }
    const env = buildEnv(
      {
        models: {
          projects: {
            model: 'project',
            belongsToOrganization: true,
            requests: { store: EmptyRules },
          },
        },
      } as any,
      { project: [] },
    );
    const res: any = await env.controllers.global.store(
      'projects',
      { name: 'dropped' },
      reqCtx(orgA),
    );
    expect(res.name).toBeUndefined();
    expect(res.organizationId).toBe(1);
  });

  it('edge: fail-closed — a registered request class with no RequestClassService throws', async () => {
    // Hand-built controller without the optional service, the way an app that
    // failed to register RhinoModule would end up.
    const env = buildEnv(cfg, seed());
    const { GlobalController } = require('../../src/controllers/global.controller');
    const bare = new GlobalController(
      env.config,
      env.resources,
      env.serializer,
      env.validator,
      env.audit,
      /* requests */ undefined,
    );
    await expect(
      bare.store('tasks', { title: 'x', projectId: ACME_PROJECT }, reqCtx(orgA)),
    ).rejects.toThrow(/RequestClassService is not available/);
    // A model with no request class is unaffected.
    await expect(
      bare.store('projects', { name: 'fine' }, reqCtx(orgA)),
    ).resolves.toMatchObject({ name: 'fine' });
  });
});

// ---------------------------------------------------------------------------
// Row 17 — explicit registration is boot-validated, never silently ignored
// ---------------------------------------------------------------------------
describe('request classes — boot validation (row 17)', () => {
  class Ok extends ResourceRequest {
    rules() {
      return z.object({});
    }
  }

  it('accepts a class for either action', () => {
    expect(() =>
      normalizeConfig({
        models: { tasks: { model: 'task', requests: { store: Ok, update: Ok } } },
      } as any),
    ).not.toThrow();
  });

  it('throws, naming the model and action, when requests.store is not a class', () => {
    expect(() =>
      normalizeConfig({
        models: { tasks: { model: 'task', requests: { store: 'TaskStoreRequest' } } },
      } as any),
    ).toThrow(
      `Model 'tasks': requests.store must be a class extending ResourceRequest; got "TaskStoreRequest".`,
    );
  });

  it('throws for a non-class requests.update', () => {
    expect(() =>
      normalizeConfig({
        models: { tasks: { model: 'task', requests: { update: { rules: 1 } } } },
      } as any),
    ).toThrow(/Model 'tasks': requests\.update must be a class extending ResourceRequest/);
  });

  it('tolerates an explicitly undefined / null action entry', () => {
    expect(() =>
      normalizeConfig({
        models: { tasks: { model: 'task', requests: { store: Ok, update: undefined } } },
      } as any),
    ).not.toThrow();
    expect(() =>
      normalizeConfig({
        models: { tasks: { model: 'task', requests: { update: null } } },
      } as any),
    ).not.toThrow();
  });

  it('is silent for a model that registers no requests at all', () => {
    expect(() => normalizeConfig({ models: { tasks: { model: 'task' } } } as any)).not.toThrow();
  });
});
