import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { buildEnv } from '../helpers/make-controller';
import { RhinoException } from '../../src/errors/rhino-exception';
import {
  ResourceRequest,
  type ResourceRequestContext,
} from '../../src/requests/resource-request';
import { runGenerate } from '../../src/cli/commands/generate.command';
import type { ReadlineInterface } from '../../src/cli/utils/prompt';

/**
 * `prepare()` runs BEFORE `rules()`, so it sees RAW client input of any JSON
 * type. An unguarded `input.title.trim()` on `{"title": ["x"]}` throws a
 * TypeError, which leaves the controller as a 500 — the client learns nothing
 * and the server logs an exception for what is an ordinary bad request.
 *
 * The documented pattern guards every string operation with `typeof` and
 * leaves a non-string untouched, so Zod rejects it with the normal 422.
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

function reqCtx() {
  return {
    user: { id: 1, userRoles: [{ organizationId: 1, permissions: ['*'] }] },
    organization: orgA,
  } as any;
}

/** The pattern the generator stub and the example app both demonstrate. */
class GuardedPrepareRequest extends ResourceRequest {
  override prepare(input: Record<string, any>): Record<string, any> {
    return {
      ...input,
      title: typeof input.title === 'string' ? input.title.trim() : input.title,
    };
  }

  rules(_ctx: ResourceRequestContext) {
    return z.object({ title: z.string().min(1).max(255) });
  }
}

const cfg: any = {
  models: { tasks: { model: 'task', requests: { store: GuardedPrepareRequest } } },
};

describe('request classes — prepare() sees raw input', () => {
  it.each([
    ['an array', ['x']],
    ['an object', { a: 1 }],
    ['a number', 42],
    ['a boolean', true],
    ['null', null],
  ])('rejects a non-string title (%s) with 422, never a 500', async (_label, title) => {
    const env = buildEnv(cfg, { task: [] });
    const err = await grab(env.controllers.global.store('tasks', { title }, reqCtx()));

    expect(err).toBeInstanceOf(RhinoException);
    expect(err.getStatus()).toBe(422);
    expect(err.getResponse()).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Validation failed',
    });
    expect((err.getResponse() as any).details.errors.title).toHaveLength(1);
  });

  it('does not String()-coerce a non-string past the z.string() rule', async () => {
    const env = buildEnv(cfg, { task: [] });
    const err = await grab(env.controllers.global.store('tasks', { title: ['x'] }, reqCtx()));
    // `String(['x'])` would be 'x' and would PASS — assert it did not.
    expect(err.getStatus()).toBe(422);
    expect(env.client._data.task).toHaveLength(0);
  });

  it('still normalizes a real string', async () => {
    const env = buildEnv(cfg, { task: [] });
    const res: any = await env.controllers.global.store(
      'tasks',
      { title: '  Trim me  ' },
      reqCtx(),
    );
    expect(res.title).toBe('Trim me');
  });
});

describe('generated request stub', () => {
  function mockRl(answers: string[]): ReadlineInterface {
    const queue = [...answers];
    return {
      question(_q: string, cb: (a: string) => void) {
        setImmediate(() => cb(queue.shift() ?? ''));
      },
      close: jest.fn(),
    };
  }

  it('demonstrates a typeof-guarded prepare, never String()-coercion', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhino-req-stub-'));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const out = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await runGenerate({ rl: mockRl(['4', 'Task', '1']), cwd: tmpDir });
      const stub = fs.readFileSync(
        path.join(tmpDir, 'src', 'requests', 'task-store.request.ts'),
        'utf8',
      );
      expect(stub).toContain("typeof input.title === 'string' ? input.title.trim() : input.title");
      expect(stub).not.toContain('String(input.');
    } finally {
      log.mockRestore();
      out.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
