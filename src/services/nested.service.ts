import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RhinoConfigService } from '../rhino.config';
import { ValidationService } from './validation.service';
import { RequestClassService } from './request-class.service';

export interface NestedOperation {
  model: string;
  action: 'create' | 'update' | 'delete';
  id?: number | string;
  data?: Record<string, any>;
}

export interface NestedExecContext {
  user?: any;
  organization?: any;
  /**
   * The matched route's group, threaded from `req.__routeGroup` by
   * `NestedController` so a request class sees the same `routeGroup` inside a
   * nested operation as it does on `POST /{resource}`.
   */
  routeGroup?: string | null;
}

export interface NestedResult {
  index: number;
  model: string;
  action: 'create' | 'update' | 'delete';
  id: any;
  data: any;
}

const REF_PATTERN = /^\$(\d+)\.([\w.]+)$/;

/**
 * Executes a batch of nested CRUD operations atomically.
 * Supports `$N.field` references to prior operations' return values.
 */
@Injectable()
export class NestedService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: RhinoConfigService,
    private readonly validation: ValidationService,
    // Optional so the service can still be constructed by hand in lightweight
    // unit tests; a model with no `requests` never needs it.
    @Optional() private readonly requests?: RequestClassService,
  ) {}

  async execute(operations: NestedOperation[], ctx: NestedExecContext): Promise<NestedResult[]> {
    const maxOps = this.config.nestedConfig().maxOperations;
    const allowed = this.config.nestedConfig().allowedModels;
    if (operations.length === 0) {
      throw new BadRequestException('No operations provided');
    }
    if (operations.length > maxOps) {
      throw new BadRequestException(`Too many operations (max ${maxOps})`);
    }

    for (const op of operations) {
      if (!op.model || !op.action) {
        throw new BadRequestException('Each operation must have model and action');
      }
      if (!['create', 'update', 'delete'].includes(op.action)) {
        throw new BadRequestException(`Unsupported action: ${op.action}`);
      }
      if ((op.action === 'update' || op.action === 'delete') && op.id == null) {
        throw new BadRequestException(`Action ${op.action} requires an id`);
      }
      if (!this.config.hasModel(op.model)) {
        throw new BadRequestException(`Unknown model: ${op.model}`);
      }
      if (allowed && !allowed.includes(op.model)) {
        throw new BadRequestException(`Model not allowed for nested: ${op.model}`);
      }
    }

    return this.prisma.$transaction(async (tx: any) => {
      const results: NestedResult[] = [];
      for (let i = 0; i < operations.length; i++) {
        const op = operations[i];
        const reg = this.config.model(op.model)!;
        const delegate = tx[this.camelize(reg.model)] ?? tx[reg.model];
        if (!delegate) {
          throw new BadRequestException(`Prisma delegate missing: ${reg.model}`);
        }

        if (op.action === 'delete') {
          const where: Record<string, any> = { id: op.id, ...this.orgScope(op.model, ctx) };
          if (reg.softDeletes) {
            const res = await delegate.updateMany({ where, data: { deletedAt: new Date() } });
            if (res.count === 0) {
              throw new BadRequestException({
                message: 'Record not found or cross-tenant',
                operationIndex: i,
              });
            }
          } else {
            const res = await delegate.deleteMany({ where });
            if (res.count === 0) {
              throw new BadRequestException({
                message: 'Record not found or cross-tenant',
                operationIndex: i,
              });
            }
          }
          results.push({ index: i, model: op.model, action: 'delete', id: op.id, data: null });
          continue;
        }

        const resolvedData = this.resolveReferences(op.data ?? {}, results);
        // 'create' is the nested wire word; the request context always uses
        // the 'store' / 'update' pair the other two stacks use.
        const action: 'store' | 'update' = op.action === 'create' ? 'store' : 'update';
        const validationCtx = {
          action,
          user: ctx.user,
          organization: ctx.organization,
        };
        const requestClass = reg.requests?.[action];
        if (requestClass && !this.requests) {
          // Fail closed — never degrade to the legacy path.
          throw new Error(
            'Rhino: RequestClassService is not available; register RhinoModule so request classes can run.',
          );
        }

        let payload: Record<string, any>;
        if (requestClass) {
          // The policy's forbidden-field gate still runs first, on the raw
          // (reference-resolved) input, and keeps today's nested envelope.
          const pre = this.validation.checkForbiddenFields(resolvedData, reg, validationCtx);
          if (pre.forbidden) {
            throw new BadRequestException({
              message: 'Validation failed',
              operationIndex: i,
              errors: { _forbidden: pre.forbidden },
            });
          }

          // The pre-update row, looked up with the SAME organization scope the
          // update itself uses, and only when a request class is present so
          // the extra query is not paid for otherwise. A miss is `null`: the
          // existing 404/403 ordering must not shift.
          let record: any = null;
          if (op.action === 'update') {
            const recordWhere: Record<string, any> = {
              id: op.id,
              ...this.orgScope(op.model, ctx),
            };
            record = await delegate.findFirst({ where: recordWhere }).catch(() => null);
          }

          const outcome = await this.requests!.attempt(requestClass, {
            user: ctx.user,
            organization: ctx.organization,
            routeGroup: ctx.routeGroup ?? null,
            action,
            record: record ?? null,
            input: pre.input,
          });
          if (outcome.ok === 'forbidden') {
            throw new ForbiddenException('This action is unauthorized.');
          }
          if (outcome.ok === false) {
            throw new BadRequestException({
              message: 'Validation failed',
              operationIndex: i,
              errors: outcome.errors,
            });
          }
          payload = outcome.data;
        } else {
          const validationResult = this.validation.validateForAction(
            resolvedData,
            reg,
            validationCtx,
          );
          if (!validationResult.valid) {
            throw new BadRequestException({
              message: 'Validation failed',
              operationIndex: i,
              errors: validationResult.errors,
            });
          }
          payload = validationResult.data!;
        }
        if (reg.belongsToOrganization && ctx.organization && op.action === 'create') {
          (payload as any).organizationId = ctx.organization.id;
        }

        if (op.action === 'create') {
          const record = await delegate.create({ data: payload });
          results.push({ index: i, model: op.model, action: 'create', id: record.id, data: record });
        } else {
          const where: Record<string, any> = { id: op.id, ...this.orgScope(op.model, ctx) };
          const res = await delegate.updateMany({ where, data: payload });
          if (res.count === 0) {
            throw new BadRequestException({
              message: 'Record not found or cross-tenant',
              operationIndex: i,
            });
          }
          const record = await delegate.findFirst({ where });
          results.push({ index: i, model: op.model, action: 'update', id: record.id, data: record });
        }
      }
      return results;
    });
  }

  /**
   * Tenant filter for a nested update/delete `where`, matching what
   * `ResourceService.orgFilter` applies on the single-record endpoints:
   *
   *   - `belongsToOrganization` model → `{ organizationId }`
   *   - owner-chained model          → the nested relation filter from the
   *                                    resolved `owner` path, e.g. a task owned
   *                                    by a project → `{ project: { organizationId } }`
   *   - no tenant context / unresolvable chain → `{}` (unscoped, as before)
   *
   * Previously only the first case was handled here, so a nested update or
   * delete of an INDIRECTLY owned model (task → project → organization) ran
   * with no tenant filter at all and one organization could write another's
   * rows through `POST /nested`. Found against the live rhino-examples server.
   */
  private orgScope(modelSlug: string, ctx: NestedExecContext): Record<string, any> {
    const org = ctx.organization;
    if (!org) return {};
    const reg = this.config.model(modelSlug);
    if (!reg) return {};
    if (reg.belongsToOrganization) return { organizationId: org.id };
    const path = this.config.orgPathFor(modelSlug);
    if (!path || path.length === 0) return {};
    let filter: Record<string, any> = { organizationId: org.id };
    for (let i = path.length - 1; i >= 0; i--) {
      filter = { [path[i]]: filter };
    }
    return filter;
  }

  private camelize(name: string): string {
    return name.charAt(0).toLowerCase() + name.slice(1);
  }

  resolveReferences(data: Record<string, any>, results: NestedResult[]): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === 'string') {
        const match = v.match(REF_PATTERN);
        if (match) {
          const idx = parseInt(match[1], 10);
          const path = match[2];
          const prior = results[idx]?.data;
          out[k] = prior ? this.readPath(prior, path) : undefined;
          continue;
        }
      }
      out[k] = v;
    }
    return out;
  }

  private readPath(obj: any, path: string): any {
    return path.split('.').reduce((acc, p) => (acc == null ? acc : acc[p]), obj);
  }
}
