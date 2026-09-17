import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { runGenerate } from './generate.command';
import type { ReadlineInterface } from '../utils/prompt';

// -----------------------------------------------------------------------
// Fake readline
// -----------------------------------------------------------------------
function mockRl(answers: string[]): ReadlineInterface {
  const queue = [...answers];
  return {
    question(_q: string, cb: (a: string) => void) {
      setImmediate(() => cb(queue.shift() ?? ''));
    },
    close: jest.fn(),
  };
}

describe('runGenerate', () => {
  let tmpDir: string;
  let consoleSpy: jest.SpyInstance;
  let stdoutSpy: jest.SpyInstance;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rhino-gen-'));
    consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    consoleSpy.mockRestore();
    stdoutSpy.mockRestore();
    jest.restoreAllMocks();
  });

  // -----------------------------------------------------------------------
  // Model
  // -----------------------------------------------------------------------
  it('generates a model stub with columns', async () => {
    // selectFromList shows options, user picks "1" (model), name="Post", columns=...
    const rl = mockRl(['1', 'Post', 'title:string, body:text, published:boolean']);
    await runGenerate({ rl, cwd: tmpDir });

    const filePath = path.join(tmpDir, 'src', 'models', 'Post.model.ts');
    expect(fs.existsSync(filePath)).toBe(true);
    const content = fs.readFileSync(filePath, 'utf8');
    expect(content).toContain('class Post');
    expect(content).toContain('title?:');
    expect(content).toContain('body?:');
    expect(content).toContain('published?:');
  });

  it('generates a model stub without columns', async () => {
    const rl = mockRl(['1', 'Article', '']);
    await runGenerate({ rl, cwd: tmpDir });

    const filePath = path.join(tmpDir, 'src', 'models', 'Article.model.ts');
    expect(fs.existsSync(filePath)).toBe(true);
    const content = fs.readFileSync(filePath, 'utf8');
    expect(content).toContain('class Article');
  });

  it('converts kebab-case name to PascalCase', async () => {
    const rl = mockRl(['1', 'blog-post', '']);
    await runGenerate({ rl, cwd: tmpDir });

    const filePath = path.join(tmpDir, 'src', 'models', 'BlogPost.model.ts');
    expect(fs.existsSync(filePath)).toBe(true);
  });

  // -----------------------------------------------------------------------
  // Policy
  // -----------------------------------------------------------------------
  it('generates a policy stub', async () => {
    const rl = mockRl(['2', 'Post']);
    await runGenerate({ rl, cwd: tmpDir });

    const filePath = path.join(tmpDir, 'src', 'policies', 'Post.policy.ts');
    expect(fs.existsSync(filePath)).toBe(true);
    const content = fs.readFileSync(filePath, 'utf8');
    expect(content).toContain('class PostPolicy extends ResourcePolicy');
  });

  // -----------------------------------------------------------------------
  // Scope
  // -----------------------------------------------------------------------
  it('generates a scope stub', async () => {
    const rl = mockRl(['3', 'Post']);
    await runGenerate({ rl, cwd: tmpDir });

    const filePath = path.join(tmpDir, 'src', 'scopes', 'Post.scope.ts');
    expect(fs.existsSync(filePath)).toBe(true);
    const content = fs.readFileSync(filePath, 'utf8');
    expect(content).toContain('class PostScope implements RhinoScope');
  });

  // -----------------------------------------------------------------------
  // Request classes (4.10.0)
  // -----------------------------------------------------------------------
  it('generates both request stubs by default', async () => {
    // 4) request, name = Task, then the action menu default ('both').
    const rl = mockRl(['4', 'Task', '']);
    await runGenerate({ rl, cwd: tmpDir });

    const storePath = path.join(tmpDir, 'src', 'requests', 'task-store.request.ts');
    const updatePath = path.join(tmpDir, 'src', 'requests', 'task-update.request.ts');
    expect(fs.existsSync(storePath)).toBe(true);
    expect(fs.existsSync(updatePath)).toBe(true);

    const store = fs.readFileSync(storePath, 'utf8');
    expect(store).toContain('export class TaskStoreRequest extends ResourceRequest');
    expect(store).toContain("import { z } from 'zod';");
    expect(store).toContain("from '@rhino-dev/rhino-nestjs'");
    // The fail-closed write-payload rule must be impossible to miss.
    expect(store).toContain('the parsed output IS the write payload');
    expect(store).toContain('rules(ctx: ResourceRequestContext)');

    const update = fs.readFileSync(updatePath, 'utf8');
    expect(update).toContain('export class TaskUpdateRequest extends ResourceRequest');
    // The update stub demonstrates a record-dependent rule.
    expect(update).toContain('ctx.record');
  });

  it('generates only the store stub when asked for store', async () => {
    const rl = mockRl(['4', 'Task', '1']);
    await runGenerate({ rl, cwd: tmpDir });
    expect(fs.existsSync(path.join(tmpDir, 'src', 'requests', 'task-store.request.ts'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(tmpDir, 'src', 'requests', 'task-update.request.ts'))).toBe(
      false,
    );
  });

  it('generates only the update stub when asked for update', async () => {
    const rl = mockRl(['4', 'Task', '2']);
    await runGenerate({ rl, cwd: tmpDir });
    expect(fs.existsSync(path.join(tmpDir, 'src', 'requests', 'task-store.request.ts'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(tmpDir, 'src', 'requests', 'task-update.request.ts'))).toBe(
      true,
    );
  });

  it('kebab-cases a multi-word request file name', async () => {
    const rl = mockRl(['4', 'BlogPost', '1']);
    await runGenerate({ rl, cwd: tmpDir });
    const filePath = path.join(tmpDir, 'src', 'requests', 'blog-post-store.request.ts');
    expect(fs.existsSync(filePath)).toBe(true);
    expect(fs.readFileSync(filePath, 'utf8')).toContain('class BlogPostStoreRequest');
  });

  it('does not overwrite an existing request stub', async () => {
    const filePath = path.join(tmpDir, 'src', 'requests', 'task-store.request.ts');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '// mine');
    const rl = mockRl(['4', 'Task', '1']);
    await runGenerate({ rl, cwd: tmpDir });
    expect(fs.readFileSync(filePath, 'utf8')).toBe('// mine');
  });

  // -----------------------------------------------------------------------
  // File already exists
  // -----------------------------------------------------------------------
  it('skips generation when file already exists', async () => {
    const filePath = path.join(tmpDir, 'src', 'models', 'Post.model.ts');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '// existing');

    const rl = mockRl(['1', 'Post', '']);
    await runGenerate({ rl, cwd: tmpDir });

    // File content should be unchanged
    expect(fs.readFileSync(filePath, 'utf8')).toBe('// existing');
  });
});
