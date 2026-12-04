import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, relative } from 'node:path';
import { validateFaultProfile } from './config.js';
import { runSuite } from './test-runner.js';
import type { SuiteEntry, TestFault } from './test-runner.js';

const presets = {
  disk: { kind: 'before-error', id: 'disk', operation: 'write', code: 'ENOSPC' },
  rename: { kind: 'before-error', id: 'rename', operation: 'rename', code: 'EIO' },
} as const satisfies Record<string, TestFault['fault']>;

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

type ListedEntry = SuiteEntry & { duplicate: boolean };

function compareEntries(left: SuiteEntry, right: SuiteEntry): number {
  const fileOrder = left.file.localeCompare(right.file);
  if (fileOrder) return fileOrder;
  for (let index = 0; index < Math.min(left.names.length, right.names.length); index++) {
    const nameOrder = left.names[index]!.localeCompare(right.names[index]!);
    if (nameOrder) return nameOrder;
    if (left.kinds[index] !== right.kinds[index]) return left.kinds[index] === 'suite' ? -1 : 1;
  }
  return left.names.length - right.names.length;
}

async function readSelection(request: IncomingMessage, entries: ListedEntry[], revision: number) {
  if (request.headers['content-type'] !== 'application/json') {
    throw new RequestError(415, 'Expected a JSON selection.');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += (chunk as Buffer).length;
    if (bytes > 4096) {
      request.resume();
      throw new RequestError(413, 'Selection is too large.');
    }
    chunks.push(chunk as Buffer);
  }
  let value: { test?: unknown; preset?: unknown; revision?: unknown; target?: unknown } | null;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError(400, 'Invalid selection.'); }
  if (!value || typeof value !== 'object' ||
      Object.keys(value).some(key => !['test', 'preset', 'revision', 'target'].includes(key))) {
    throw new RequestError(400, 'Choose a test and a fault from the list.');
  }
  if (value.revision !== revision || revision === 0) throw new RequestError(409, 'Reload the test list.');
  if (typeof value.test !== 'number' || !Number.isInteger(value.test) || !entries[value.test] || entries[value.test]?.duplicate ||
      typeof value.preset !== 'string' || !Object.hasOwn(presets, value.preset)) {
    throw new RequestError(400, 'Choose a test and a fault from the list.');
  }
  const preset = presets[value.preset as keyof typeof presets];
  if (value.target === undefined) return { entry: entries[value.test]!, fault: preset };
  try {
    const target = typeof value.target === 'string' ? value.target.replace(/^(?:\.\/)+/, '') : value.target;
    const fault = validateFaultProfile({ ...preset, target: { path: target } });
    return { entry: entries[value.test]!, fault: { ...preset, target: fault.target } };
  } catch {
    throw new RequestError(400, 'Use a target path relative to the project folder.');
  }
}

async function requireNpmTest(): Promise<void> {
  let manifest: { scripts?: { test?: unknown } } | undefined;
  try { manifest = JSON.parse(await readFile('package.json', 'utf8')); } catch { /* report the project requirement below */ }
  if (typeof manifest?.scripts?.test !== 'string' || !manifest.scripts.test.trim()) {
    throw new Error('Run hugr-break ui in the project folder containing a package.json with an npm test script.');
  }
}

function openBrowser(url: string): void {
  if (process.env.CI) return;
  const opener = process.platform === 'darwin' ? 'open'
    : process.platform === 'linux' && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) ? 'xdg-open' : undefined;
  if (!opener) return;
  const child = spawn(opener, [url], { stdio: 'ignore', detached: true });
  child.once('error', () => {}); // The terminal already shows the URL.
  child.unref();
}

export async function runTestUi(args: string[]): Promise<number> {
  const usage = 'Usage: hugr-break ui [--no-open]\n';
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage);
    return 0;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== '--no-open')) {
    process.stderr.write(usage);
    return 2;
  }

  try {
    await requireNpmTest();
    const html = await readFile(new URL('../src/test-ui.html', import.meta.url), 'utf8');
    const nonce = randomBytes(18).toString('base64url');
    const base = `/${randomBytes(24).toString('base64url')}/`;
    const page = html.replaceAll('BREAK_NONCE', nonce);
    const root = process.cwd();
    let origin = '';
    let entries: ListedEntry[] = [];
    let revision = 0;
    let active: { id: string; controller: AbortController; output: string } | undefined;

    const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, async (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy',
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);

      if (!origin || request.headers.host !== new URL(origin).host || !request.url?.startsWith(base)) {
        sendJson(response, 404, { error: 'Not found.' });
        return;
      }
      const route = request.url.slice(base.length);
      if (request.method === 'GET' && route === '') {
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
        return;
      }
      const id = request.headers['x-break-action'];
      if (request.method === 'GET' && route === 'progress') {
        const job = active?.id === id ? active : undefined;
        sendJson(response, 200, { output: job?.output ?? '', running: job !== undefined });
        return;
      }
      if (request.method !== 'POST' || !['discover', 'run', 'cancel', 'rule'].includes(route)) {
        sendJson(response, 404, { error: 'Not found.' });
        return;
      }
      if (request.headers.origin !== origin) {
        sendJson(response, 403, { error: 'Open Break from its local address.' });
        return;
      }

      if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) {
        sendJson(response, 400, { error: 'Invalid action identifier.' });
        return;
      }
      if (route === 'cancel') {
        const job = active?.id === id ? active : undefined;
        job?.controller.abort();
        sendJson(response, 202, { stopping: job !== undefined });
        return;
      }

      try {
        const selection = route === 'run' || route === 'rule' ? await readSelection(request, entries, revision) : undefined;
        if (active) throw new RequestError(409, 'The test suite is already running.');
        if (selection && !entries.includes(selection.entry)) throw new RequestError(409, 'Reload the test list.');
        if (route === 'rule' && selection) {
          const { file, names, kinds } = selection.entry;
          sendJson(response, 200, { selection: { file: relative(root, file), names, kinds }, fault: selection.fault });
          return;
        }
        const job = { id, controller: new AbortController(), output: '' };
        active = job;
        const capture = (text: string) => { job.output = (job.output + text).slice(-64_000); };
        try {
          const result = await runSuite(['npm', 'test'], selection && {
            tests: [selection.entry.names], file: selection.entry.file, kinds: selection.entry.kinds, fault: selection.fault,
          }, capture, job.controller.signal);
          if (selection) {
            sendJson(response, 200, { code: result.code, missed: result.missed.length > 0, attempted: result.attempts, output: job.output, cancelled: job.controller.signal.aborted,
              hits: result.hits.map(hit => ({ test: hit.test, path: relative(root, hit.path) })) });
          } else {
            const cancelled = job.controller.signal.aborted;
            if (!cancelled) {
              entries = result.entries.sort(compareEntries);
              revision++;
            }
            sendJson(response, 200, { code: result.code, output: job.output, cancelled, revision, project: basename(root),
              entries: entries.map((entry, id) => ({ ...entry, file: relative(root, entry.file), id })) });
          }
        } finally {
          active = undefined;
        }
      } catch (error) {
        if (!response.destroyed) sendJson(response, error instanceof RequestError ? error.status : 500,
          { error: error instanceof Error ? error.message : String(error) });
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not start the local Break window.');
    origin = `http://127.0.0.1:${address.port}`;
    const url = origin + base;
    const close = () => server.close();
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    process.stdout.write(`HuGR Break · ${url}\n`);
    if (!args.includes('--no-open')) openBrowser(url);
    try { await once(server, 'close'); } finally {
      process.removeListener('SIGINT', close);
      process.removeListener('SIGTERM', close);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`Break: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
