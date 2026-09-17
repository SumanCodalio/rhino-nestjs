import type { ZodSchema } from 'zod';

/**
 * Everything a request class is allowed to see about the write it is
 * validating. The six values are identical across the Laravel, Rails and
 * NestJS implementations; only the delivery differs (NestJS passes them as a
 * `ctx` argument, Laravel exposes `$this->…()` helpers, Rails `attr_reader`s).
 *
 *   - `user`         the authenticated user (`req.user`), or undefined
 *   - `organization` the resolved tenant (`req.organization`); undefined in a
 *                    non-tenant route group and in single-tenant apps
 *   - `routeGroup`   the matched route's group name, `null` when unknown
 *   - `action`       `'store'` or `'update'` — never `'create'`
 *   - `record`       the PRE-UPDATE record on update, `null` on store (and on
 *                    a nested update whose row could not be found)
 *   - `input`        the client input, after the policy's forbidden-field gate
 *                    and after `prepare()` has run
 */
export interface ResourceRequestContext<TUser = any, TOrg = any, TRecord = any> {
  user?: TUser;
  organization?: TOrg;
  routeGroup?: string | null;
  action: 'store' | 'update';
  record: TRecord | null;
  input: Record<string, any>;
}

/**
 * Base class for a per-model, per-action request class — the NestJS sibling of
 * `Rhino\Http\Requests\ResourceRequest` (Laravel) and `Rhino::ResourceRequest`
 * (Rails). Register one on a model with:
 *
 * ```ts
 * { model: 'Task', requests: { store: TaskStoreRequest, update: TaskUpdateRequest } }
 * ```
 *
 * The pipeline Rhino runs is, in order: `prepare?` → `authorize` → `rules` →
 * `safeParse`. The parse OUTPUT is the write payload — a field with no rule in
 * the schema is silently dropped and never persisted (Zod object schemas strip
 * unknown keys). Declare every field you want written.
 *
 * Rhino does NOT intersect the schema with the policy's
 * `permittedAttributesForCreate/Update`; the policy gate runs BEFORE the
 * request class and rejects anything the role may not set. Write the schema so
 * the narrowest permitted role can satisfy it, branching on `ctx.user`,
 * `ctx.record` or `ctx.routeGroup` where rules differ.
 *
 * There is deliberately no `messages()` (Zod carries messages in the schema)
 * and no `after()` hook (`.superRefine()` covers it).
 *
 * A request class with constructor dependencies MUST be registered as a
 * provider in the consuming module — Rhino resolves it through `ModuleRef` and
 * otherwise falls back to `new Cls()`, which would leave injected services
 * undefined.
 */
export abstract class ResourceRequest {
  /**
   * Authorization hook, narrower than the policy's `create?`/`update?` gate,
   * which has already passed by the time this runs. Returning false produces a
   * 403 byte-identical to a policy denial — the message may not be customized,
   * so a denial can never reveal why it was denied.
   */
  authorize(_ctx: ResourceRequestContext): boolean | Promise<boolean> {
    return true;
  }

  /**
   * Optional normalization hook, run BEFORE `authorize` (so `authorize` and
   * `rules` both see normalized input) and AFTER the policy's forbidden-field
   * gate (so it can never launder a denied field past the policy).
   *
   * Whatever it returns replaces the input for the rest of the pipeline. A
   * non-object return value (null, undefined, a scalar, an array) is treated
   * as "no change" and the original input is kept.
   *
   * Values written here are server-authored and trusted like
   * `organizationId` — but they are still only persisted when a rule in
   * `rules()` covers the key.
   */
  prepare?(
    input: Record<string, any>,
    ctx: ResourceRequestContext,
  ): Record<string, any> | Promise<Record<string, any>>;

  /**
   * The Zod schema for this action. May be async, and may branch on any part
   * of the context.
   */
  abstract rules(ctx: ResourceRequestContext): ZodSchema | Promise<ZodSchema>;
}
