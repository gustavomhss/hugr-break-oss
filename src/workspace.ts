import { lstat, mkdir, mkdtemp, readdir, readFile, rmdir, unlink, writeFile, chmod } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { BreakError, BudgetError, canonical, digest, sha256 } from './core.js';
import type { FixtureEntry, FixtureManifest } from './internal.js';
import type { JsonValue, Limits } from './types.js';

export function logicalPath(path: string): void {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\') || path.includes('\0') ||
      path.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new BreakError('CONFIG_INVALID', 'Expected a relative POSIX path');
  }
}

/** Check existing path components. The model excludes hostile concurrent writers. */
export async function noLinks(path: string, allowMissing = false): Promise<void> {
  const absolute = resolve(path);
  let current: string = sep;
  for (const part of absolute.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw new BreakError('UNSUPPORTED_CAPABILITY');
    } catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

export async function artifactPath(root: string, path: string, allowMissing = false): Promise<string> {
  logicalPath(path);
  const full = resolve(root, path);
  const rel = relative(resolve(root), full);
  if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new BreakError('CORRUPT_ARTIFACT');
  try { await noLinks(full, allowMissing); } catch { throw new BreakError('CORRUPT_ARTIFACT'); }
  return full;
}

export async function fixtureManifest(root: string, seedData: JsonValue, limits: Limits, initial = false): Promise<FixtureManifest> {
  await noLinks(root);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) throw new BreakError('UNSUPPORTED_CAPABILITY');
  const entries: FixtureEntry[] = [];
  let totalBytes = 0n;
  const maxBytes = initial ? Math.min(limits.maxFixtureBytes, limits.maxWorkspaceBytes) : limits.maxWorkspaceBytes;
  async function visit(directory: string, prefix: string): Promise<void> {
    const names = (await readdir(directory)).sort();
    for (const name of names) {
      const path = prefix ? `${prefix}/${name}` : name;
      logicalPath(path);
      const full = join(directory, name);
      const before = await lstat(full, {bigint:true});
      if (++entryCount > limits.maxFixtureEntries) throw new BudgetError('maxFixtureEntries', limits.maxFixtureEntries, entryCount);
      if (before.isSymbolicLink() || (!before.isDirectory() && !before.isFile()) || (before.isFile() && before.nlink !== 1n)) {
        throw new BreakError('UNSUPPORTED_CAPABILITY');
      }
      if (before.isDirectory()) {
        entries.push({ path, type: 'directory', mode: Number(before.mode & 0o7777n) });
        await visit(full, path);
      } else {
        totalBytes += before.size;
        if (totalBytes > BigInt(maxBytes)) throw new BudgetError(
          initial && limits.maxFixtureBytes <= limits.maxWorkspaceBytes ? 'maxFixtureBytes' : 'maxWorkspaceBytes', maxBytes,
          totalBytes);
        const bytes = await readFile(full);
        const after = await lstat(full, {bigint:true});
        if (BigInt(bytes.byteLength) !== before.size || before.ino !== after.ino || after.nlink !== 1n || !after.isFile() ||
            before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.mode !== after.mode) {
          throw new BreakError('FIXTURE_DRIFT');
        }
        entries.push({ path, type: 'file', mode: Number(before.mode & 0o7777n), size: bytes.byteLength, sha256: sha256(bytes) });
      }
    }
  }
  let entryCount = 0;
  await visit(root, '');
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const value = { schemaVersion: '1.0.0' as const, entries, seedDataDigest: digest('seed-data', seedData), totalBytes:Number(totalBytes) };
  return { ...value, digest: digest('fixture', value) };
}

export class WorkspaceOwner {
  readonly campaignId = randomUUID();
  readonly roots = new Map<string, { path: string; terminated: boolean; retained: boolean }>();
  private constructor(readonly directory: string) {}

  static async create(requested?: string): Promise<WorkspaceOwner> {
    let directory: string;
    if (requested !== undefined) {
      directory = resolve(requested);
      await noLinks(directory, true);
      try { await mkdir(dirname(directory), { recursive: true }); } catch { throw new BreakError('RECORDER_ERROR'); }
      // Exclusivity prevents replacing prior evidence, even an apparently empty campaign.
      try { await mkdir(directory, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new BreakError('CONFIG_INVALID', 'campaignDir must not already exist');
        throw new BreakError('RECORDER_ERROR');
      }
    } else {
      directory = await mkdtemp(join(tmpdir(), 'break-campaign-'));
    }
    await chmod(directory, 0o700);
    await mkdir(join(directory, '_workspaces'), { mode: 0o700 });
    const owner = new WorkspaceOwner(directory);
    await owner.save();
    return owner;
  }

  private async save(): Promise<void> {
    await writeFile(join(this.directory, 'ownership.json'), canonical({ schemaVersion: '1.0.0', campaignId: this.campaignId,
      roots: [...this.roots].map(([id, entry]) => ({ id, path: relative(this.directory, entry.path).split(sep).join('/'),
        terminated: entry.terminated, retained: entry.retained })) }), { mode: 0o600 });
  }

  async createRoot(id: string): Promise<string> {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || this.roots.has(id)) throw new BreakError('HARNESS_ERROR');
    const path = join(this.directory, '_workspaces', id);
    await mkdir(path, { mode: 0o700 });
    this.roots.set(id, { path, terminated: true, retained: true });
    await this.save();
    return path;
  }

  async setTerminated(id: string, terminated: boolean): Promise<void> {
    const root = this.roots.get(id);
    if (!root) throw new BreakError('HARNESS_ERROR');
    root.terminated = terminated;
    await this.save();
  }

  async cleanup(id: string): Promise<void> {
    const root = this.roots.get(id);
    if (!root || !root.terminated) throw new BreakError('STOP_UNCONFIRMED');
    // Never chmod or follow links to make cleanup succeed. Refuse suspicious trees.
    async function remove(path: string): Promise<void> {
      const stat = await lstat(path);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1)) throw new BreakError('CLEANUP_FAILED');
      if (stat.isDirectory()) {
        for (const child of await readdir(path)) await remove(join(path, child));
        await rmdir(path);
      } else if (stat.isFile()) await unlink(path);
      else throw new BreakError('CLEANUP_FAILED');
    }
    try {
      await noLinks(root.path);
      await remove(root.path);
      root.retained = false;
      await this.save();
    } catch { throw new BreakError('CLEANUP_FAILED'); }
  }
}
