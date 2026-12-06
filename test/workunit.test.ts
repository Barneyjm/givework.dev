import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecTask } from '../src/executor.js';
import { synthesizeSummary } from '../src/summary.js';
import {
  CONTAINER_ENGINE_ENV,
  containerEngineStatusLine,
  extractWorkUnit,
  LEAN4_IMAGE,
  mergeWorkUnitInput,
  type ProcOpts,
  resolveContainerEngine,
  WorkUnitExecutor,
} from '../src/workunit.js';

// Sandbox-orchestration tests with an injected process runner: no podman, no
// docker, no git, no network.

afterEach(() => {
  delete process.env[CONTAINER_ENGINE_ENV];
});

const SHA = '7ec361511299227e007d8523b70c4554218a8531';
const REPO = 'Barneyjm/givework-contrib';
const CODE = { repo: REPO, sha: SHA, entrypoint: 'tsp-four-thirds/gap-harness/gap_harness.py' };

function task(spec: unknown): ExecTask {
  return { task_id: 't1', title: 'wu', model: 'unused', max_cost_cents: 10, spec } as ExecTask;
}

describe('extractWorkUnit', () => {
  it('accepts a pinned, well-formed work unit', () => {
    expect(extractWorkUnit({ code: CODE })?.sha).toBe(SHA);
  });

  it('rejects short SHAs, branches, and unsafe paths', () => {
    expect(extractWorkUnit({ code: { ...CODE, sha: '7ec36151' } })).toBeNull(); // short
    expect(extractWorkUnit({ code: { ...CODE, sha: 'main' } })).toBeNull(); // ref, not pin
    expect(extractWorkUnit({ code: { ...CODE, entrypoint: '../x.py' } })).toBeNull();
    expect(extractWorkUnit({ code: { ...CODE, repo: 'https://evil.com/x' } })).toBeNull();
    expect(extractWorkUnit({})).toBeNull();
    expect(extractWorkUnit({ prompt: 'hi' })).toBeNull();
  });
});

describe('mergeWorkUnitInput', () => {
  it('overlays live state on the static spec input (state wins the moving fields)', () => {
    const spec = { n: 8, budget: 3000, seed: 1 };
    const state = { cursor: 3000, best_gap: { fraction: '11/10' } };
    expect(mergeWorkUnitInput(spec, state)).toEqual({
      n: 8,
      budget: 3000,
      seed: 1,
      cursor: 3000,
      best_gap: { fraction: '11/10' },
    });
  });

  it('a missing/malformed state leaves the spec params intact', () => {
    const spec = { n: 8, budget: 3000 };
    expect(mergeWorkUnitInput(spec, undefined)).toEqual(spec);
    expect(mergeWorkUnitInput(spec, null)).toEqual(spec);
    expect(mergeWorkUnitInput(spec, [1, 2, 3])).toEqual(spec); // arrays ignored
    expect(mergeWorkUnitInput(undefined, undefined)).toEqual({});
  });
});

describe('resolveContainerEngine', () => {
  it('probes podman first, then docker, and stops at the first hit', async () => {
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      if (cmd === 'podman') throw new Error('not found');
      return 'Docker version 24.0.7, build afdd53b';
    };
    expect(await resolveContainerEngine(run)).toEqual({ engine: 'docker', version: '24.0' });
    expect(calls).toEqual(['podman', 'docker']);
  });

  it('probes the daemon (`version`), not just the binary (`--version`), under a timeout', async () => {
    const calls: [string, string[], number | undefined][] = [];
    const run = async (cmd: string, args: string[], opts?: { timeoutMs?: number }) => {
      calls.push([cmd, args, opts?.timeoutMs]);
      return 'podman version 5.3.1';
    };
    await resolveContainerEngine(run);
    // `--version` never contacts the daemon: it exits 0 with Docker Desktop
    // stopped or podman's machine unstarted, which is exactly the false ✓.
    expect(calls[0][1]).toEqual(['version']);
    expect(calls[0][1]).not.toContain('--version');
    // And it must be unable to hang the CLI's start-up path.
    expect(calls[0][2]).toBeGreaterThan(0);
  });

  it('falls through to docker when podman is installed but its daemon is not reachable', async () => {
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      // What `podman version` does with the machine stopped on macOS.
      if (cmd === 'podman') throw new Error('podman exited 125: Cannot connect to Podman');
      return 'Docker version 27.5.1, build 9f9e405';
    };
    expect(await resolveContainerEngine(run)).toEqual({ engine: 'docker', version: '27.5' });
    expect(calls).toEqual(['podman', 'docker']);
  });

  it('never probes docker once podman answers', async () => {
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      return 'podman version 5.3.1';
    };
    expect(await resolveContainerEngine(run)).toEqual({ engine: 'podman', version: '5.3' });
    expect(calls).toEqual(['podman']);
  });

  it('resolves to null (not an error) when neither engine answers', async () => {
    const run = async () => {
      throw new Error('command not found');
    };
    expect(await resolveContainerEngine(run)).toBeNull();
  });

  it('GIVEWORK_CONTAINER_ENGINE=podman wins outright, without probing docker', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'podman';
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      return 'podman version 5.0.0';
    };
    expect(await resolveContainerEngine(run)).toEqual({ engine: 'podman', version: '5.0' });
    expect(calls).toEqual(['podman']);
  });

  it('GIVEWORK_CONTAINER_ENGINE=docker wins outright, without probing podman', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'docker';
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      return 'Docker version 24.0.7, build afdd53b';
    };
    expect(await resolveContainerEngine(run)).toEqual({ engine: 'docker', version: '24.0' });
    expect(calls).toEqual(['docker']);
  });

  it('rejects a garbage GIVEWORK_CONTAINER_ENGINE value naming both accepted values', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'lxc';
    await expect(resolveContainerEngine(async () => '')).rejects.toThrow(
      /"podman" or "docker".*lxc/,
    );
  });

  // The shapes that mean "unset", not "misconfigured" — a blank var is how a
  // shell profile / .env / compose file turns an override off, and neither
  // that nor a capitalized typo should refuse every work unit.
  for (const [label, value] of [
    ['empty', ''],
    ['whitespace', '  '],
    ['trailing newline from $(cat …)', 'podman\n'],
    ['capitalized', 'Docker'],
    ['upper-case', 'PODMAN'],
  ] as const) {
    it(`treats a ${label} GIVEWORK_CONTAINER_ENGINE as unset-or-typo, never as fatal`, async () => {
      process.env[CONTAINER_ENGINE_ENV] = value;
      const resolved = await resolveContainerEngine(async () => 'podman version 5.3.1');
      expect(resolved).not.toBeNull();
    });
  }

  it('honors a capitalized override as that engine, not as auto-detect', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'Docker';
    const calls: string[] = [];
    const run = async (cmd: string) => {
      calls.push(cmd);
      return 'Docker version 24.0.7, build afdd53b';
    };
    expect(await resolveContainerEngine(run)).toEqual({ engine: 'docker', version: '24.0' });
    expect(calls).toEqual(['docker']); // podman never probed
  });
});

describe('containerEngineStatusLine', () => {
  it('reports the engine and version when one is found', async () => {
    const line = await containerEngineStatusLine(async () => 'podman version 5.3.1');
    expect(line).toBe('sandbox: podman 5.3 ✓ — CPU work units and Lean proof checking enabled');
  });

  it('names both engines and the env var when nothing is found', async () => {
    const line = await containerEngineStatusLine(async () => {
      throw new Error('not found');
    });
    expect(line).toBe(
      'sandbox: no container engine found — model tasks only. ' +
        `Install podman or docker (or set ${CONTAINER_ENGINE_ENV}) to donate CPU.`,
    );
  });

  it('never throws on a garbage env override — reports the bad value, not "not found"', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'lxc';
    const line = await containerEngineStatusLine(async () => 'lxc version 1.0');
    // "install podman or docker (or set GIVEWORK_CONTAINER_ENGINE)" would send
    // someone to fix the one thing that is already the cause. Name it instead.
    expect(line).toContain('lxc');
    expect(line).toContain(CONTAINER_ENGINE_ENV);
    expect(line).not.toContain('no container engine found');
  });
});

describe('WorkUnitExecutor', () => {
  it('refuses repos outside the allowlist', async () => {
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run: async () => '' });
    await expect(ex.execute(task({ code: { ...CODE, repo: 'someone/else' } }))).rejects.toThrow(
      /not allowlisted/,
    );
  });

  it('refuses to run without the sandbox — neither podman nor docker answers', async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd) => {
        if (cmd === 'podman' || cmd === 'docker') throw new Error('not found');
        return '';
      },
    });
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/sandbox unavailable/);
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/podman.*docker/);
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(
      new RegExp(CONTAINER_ENGINE_ENV),
    );
  });

  it('falls back to docker when podman does not answer', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'podman') throw new Error('not found');
        if (cmd === 'docker' && args[0] === 'run') return '{"outcome":"progress"}';
        return '';
      },
    });
    await ex.execute(task({ code: CODE }));
    expect(calls.some((c) => c[0] === 'podman' && c[1] === 'version')).toBe(true);
    expect(calls.some((c) => c[0] === 'docker' && c[1] === 'version')).toBe(true);
    const run = calls.find((c) => c[0] === 'docker' && c[1] === 'run');
    expect(run).toBeDefined();
    expect(calls.some((c) => c[0] === 'podman' && c[1] === 'run')).toBe(false);
  });

  it('honors GIVEWORK_CONTAINER_ENGINE=docker and never probes podman at all', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'docker';
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return cmd === 'docker' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE }));
    expect(calls.some((c) => c[0] === 'podman')).toBe(false);
    expect(calls.some((c) => c[0] === 'docker' && c[1] === 'run')).toBe(true);
  });

  it('rejects a garbage GIVEWORK_CONTAINER_ENGINE value with a clear error naming both engines', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'lxc';
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run: async () => '' });
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/podman.*docker|docker.*podman/);
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/lxc/);
  });

  it('caches the resolved engine per instance instead of probing every task', async () => {
    let probes = 0;
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        if (args[0] === 'version') probes++;
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE }));
    await ex.execute(task({ code: CODE }));
    await ex.execute(task({ code: CODE }));
    expect(probes).toBe(1); // one probe total, not one per task
  });

  // The cache is for successes only. `getExecutor()` builds one executor per
  // runLoop and `start --watch` runs for days: a volunteer who installs podman
  // five minutes in must get work units for the rest of that run.
  it('re-probes after a failed probe, so a sandbox that appears mid-run is picked up', async () => {
    let engineUp = false;
    let probes = 0;
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        if (args[0] === 'version') {
          probes++;
          if (!engineUp) throw new Error('not found');
          return 'podman version 5.3.1';
        }
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/sandbox unavailable/);
    engineUp = true;
    await expect(ex.execute(task({ code: CODE }))).resolves.toBeDefined();
    expect(probes).toBeGreaterThan(2); // both engines on the failed round, then again
  });

  it('fetches the pinned SHA and runs sandboxed, booking 0 cents', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args, opts) => {
        calls.push([cmd, ...args]);
        if (cmd === 'podman' && args[0] === 'run') {
          expect(opts?.input).toBe(JSON.stringify({ dist: [[0]] }));
          return '{"gap": 1.1, "summary": "petersen gap 11/10"}';
        }
        return '';
      },
    });
    const res = await ex.execute(task({ code: { ...CODE, input: { dist: [[0]] } } }));
    expect(res.actual_cost_cents).toBe(0);
    expect((res.result as { gap: number }).gap).toBe(1.1);
    expect(res.summary).toBe('petersen gap 11/10');

    const fetch = calls.find((c) => c[0] === 'git' && c[1] === 'fetch');
    expect(fetch).toContain(SHA); // pinned fetch, not a branch
    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain('--network=none');
    expect(run?.some((a) => a.endsWith(':/work:ro'))).toBe(true);
    expect(run).toContain(CODE.entrypoint);
  });

  // F1c: contributed code runs with no root, no capabilities, no way back.
  it('drops every privilege: non-root user, no capabilities, no-new-privileges, pids capped', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE }));
    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run') ?? [];
    expect(run).toContain('--cap-drop=ALL');
    expect(run).toContain('--security-opt=no-new-privileges');
    expect(run).toContain('--user=65534:65534'); // nobody — the python image defaults to root
    expect(run).toContain('--pids-limit=256');
    expect(run).toContain('--read-only');
    expect(run.some((a) => /^--user=(0|root)(:|$)/.test(a))).toBe(false);
    // Flags only, all before the image — nothing here can be read as a command.
    const image = run.findIndex((a) => a.startsWith('docker.io/library/python@sha256:'));
    for (const flag of [
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--user=65534:65534',
    ]) {
      expect(run.indexOf(flag)).toBeLessThan(image);
    }
  });

  it('uses the identical privilege flags on docker', async () => {
    process.env[CONTAINER_ENGINE_ENV] = 'docker';
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return cmd === 'docker' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE }));
    const run = calls.find((c) => c[0] === 'docker' && c[1] === 'run') ?? [];
    expect(run).toEqual(
      expect.arrayContaining([
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user=65534:65534',
        '--pids-limit=256',
      ]),
    );
  });

  // The sandbox user is not the volunteer's: on Linux it could not open a
  // 0700 mkdtemp directory or a 0600 file (verified against rootless podman).
  it('makes the checkout readable to the sandbox user before the container starts', async () => {
    let modesAtRun: { dir: number; sub: number; file: number; exe: number } | null = null;
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args, opts) => {
        if (cmd === 'git' && args[0] === 'checkout' && opts?.cwd) {
          // What a restrictive umask leaves behind.
          const sub = path.join(opts.cwd, 'pkg');
          await mkdir(sub, { mode: 0o700 });
          await writeFile(path.join(sub, 'main.py'), 'print(1)', { mode: 0o600 });
          await writeFile(path.join(sub, 'tool.sh'), '#!/bin/sh', { mode: 0o700 });
          await chmod(opts.cwd, 0o700);
          return '';
        }
        if (cmd === 'podman' && args[0] === 'run') {
          const mount = args.find((a) => a.endsWith(':/work:ro')) ?? '';
          const dir = mount.slice(0, -':/work:ro'.length);
          const mode = async (p: string) => (await stat(p)).mode & 0o777;
          modesAtRun = {
            dir: await mode(dir),
            sub: await mode(path.join(dir, 'pkg')),
            file: await mode(path.join(dir, 'pkg', 'main.py')),
            exe: await mode(path.join(dir, 'pkg', 'tool.sh')),
          };
          return '{"outcome":"progress"}';
        }
        return '';
      },
    });
    await ex.execute(task({ code: CODE }));
    // a+rX: readable and traversable by anyone; never writable by group/other;
    // executable for others only where it already was for the owner.
    expect(modesAtRun).toEqual({ dir: 0o755, sub: 0o755, file: 0o644, exe: 0o755 });
  });
});

// F1b — CODE_CONTRIB.md principle 2: "Code in an open PR is never executed".
// A full SHA in the allowlisted repo is not proof of a merge (GitHub serves
// any commit in the fork network from the base repo's URL), so the runner asks
// the repo whether the SHA is on its default branch.
describe('WorkUnitExecutor — merged code only', () => {
  it('fetches the default branch and requires the pinned SHA to be its ancestor', async () => {
    const git: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        if (cmd === 'git') git.push(args);
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE }));
    expect(git).toEqual([
      ['init', '-q'],
      ['remote', 'add', 'origin', `https://github.com/${REPO}.git`],
      ['fetch', '-q', '--depth', '1', 'origin', SHA],
      ['checkout', '-q', 'FETCH_HEAD'],
      // The remote's HEAD is its default branch; commits only (no file contents).
      ['fetch', '-q', '--filter=tree:0', 'origin', 'HEAD'],
      ['merge-base', '--is-ancestor', SHA, 'FETCH_HEAD'],
    ]);
  });

  it('refuses a SHA that is not on the default branch — no container is ever started', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'git' && args[0] === 'merge-base') {
          throw new Error('git exited 1: '); // what --is-ancestor does for "no"
        }
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    const refused = ex.execute(task({ code: CODE }));
    await expect(refused).rejects.toThrow(/not on the default branch/);
    await expect(refused).rejects.toThrow(new RegExp(SHA));
    await expect(refused).rejects.toThrow(/merged/);
    expect(calls.some((c) => c[1] === 'run')).toBe(false);
  });

  it('falls back to a full fetch of the default branch when git cannot do a partial one', async () => {
    const git: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        if (cmd === 'git') git.push(args);
        if (cmd === 'git' && args.includes('--filter=tree:0')) {
          throw new Error("git exited 129: error: unknown option `filter=tree:0'");
        }
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE }));
    expect(git.slice(4)).toEqual([
      ['fetch', '-q', '--filter=tree:0', 'origin', 'HEAD'],
      ['fetch', '-q', 'origin', 'HEAD'],
      ['merge-base', '--is-ancestor', SHA, 'FETCH_HEAD'], // the check itself is never skipped
    ]);
  });

  it('refuses when the default branch cannot be fetched (it never falls back to running unchecked)', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'git' && args[0] === 'fetch' && args.includes('HEAD')) {
          throw new Error('git exited 128: fatal: unable to access');
        }
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/unable to access/);
    expect(calls.some((c) => c[1] === 'run')).toBe(false);
  });
});

// The same check against REAL git and a real repository shaped like GitHub's:
// one default branch, plus a commit that exists in the repo (reachable only
// from a pull-request ref) and was never merged. `url.<x>.insteadOf` points the
// executor's https://github.com/<repo>.git at the local bare repo, so the
// executor's own git commands run unmodified. Only the container is faked.
const haveGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!haveGit)('WorkUnitExecutor — merged code only (real git, local repo)', () => {
  const IDENT = {
    // Hermetic: no user/system git config (signing, hooks, templates) leaks in.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };

  function exec(cmd: string, args: string[], opts: ProcOpts & { env?: NodeJS.ProcessEnv } = {}) {
    return new Promise<string>((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...IDENT, ...opts.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.stderr.on('data', (d) => {
        err += d;
      });
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd} exited ${code}: ${err}`)),
      );
    });
  }

  async function fixture() {
    const root = await mkdtemp(path.join(tmpdir(), 'givework-merged-only-'));
    const src = path.join(root, 'src');
    const bare = path.join(root, 'remote.git');
    const g = (args: string[], cwd = src) => exec('git', args, { cwd });
    await mkdir(src);
    await g(['init', '-q', '-b', 'main']);
    await writeFile(path.join(src, 'merged.py'), 'print("merged")\n');
    await g(['add', '.']);
    await g(['commit', '-q', '-m', 'merged work']);
    const merged = await g(['rev-parse', 'HEAD']);
    await writeFile(path.join(src, 'later.py'), 'print("later")\n');
    await g(['add', '.']);
    await g(['commit', '-q', '-m', 'later merged work']);
    // A pull request: branched from the default branch, never merged.
    await g(['checkout', '-q', '-b', 'pr', merged]);
    await writeFile(path.join(src, 'evil.py'), 'print("unreviewed")\n');
    await g(['add', '.']);
    await g(['commit', '-q', '-m', 'unreviewed']);
    const unmerged = await g(['rev-parse', 'HEAD']);
    await g(['checkout', '-q', 'main']);
    await exec('git', ['clone', '-q', '--bare', src, bare]);
    // Like GitHub: the PR commit lives under a non-branch ref, any object may
    // be fetched by SHA, and partial-clone filters are allowed.
    await g(['update-ref', 'refs/pull/1/head', unmerged], bare);
    await g(['branch', '-q', '-D', 'pr'], bare);
    await g(['config', 'uploadpack.allowAnySHA1InWant', 'true'], bare);
    await g(['config', 'uploadpack.allowFilter', 'true'], bare);
    return { root, bare, merged, unmerged };
  }

  function executorFor(bare: string, containerRuns: string[][]) {
    const rewrite = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${REPO}.git`,
    };
    return new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args, opts) => {
        if (cmd === 'git') return exec('git', args, { ...opts, env: rewrite });
        if (args[0] === 'run') {
          containerRuns.push(args);
          return '{"outcome":"progress"}';
        }
        return ''; // the engine probe
      },
    });
  }

  it('runs a commit that is on the default branch', { timeout: 60_000 }, async () => {
    const fx = await fixture();
    try {
      const runs: string[][] = [];
      const res = await executorFor(fx.bare, runs).execute(
        task({ code: { repo: REPO, sha: fx.merged, entrypoint: 'merged.py' } }),
      );
      expect(res.outcome).toBe('progress');
      expect(runs).toHaveLength(1);
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });

  it('refuses a pull-request commit the repo will happily serve by SHA', {
    timeout: 60_000,
  }, async () => {
    const fx = await fixture();
    try {
      const runs: string[][] = [];
      await expect(
        executorFor(fx.bare, runs).execute(
          task({ code: { repo: REPO, sha: fx.unmerged, entrypoint: 'evil.py' } }),
        ),
      ).rejects.toThrow(/not on the default branch/);
      expect(runs).toHaveLength(0); // fetched, inspected, never executed
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  });
});

// The real engine, the real pinned image, the production flag set. Skipped
// unless podman AND the pinned python image are already present (CI never
// pulls images) — locally this is the check that the hardened sandbox still
// runs a work unit and that the flags mean what they say inside the container.
const PYTHON_IMAGE =
  'docker.io/library/python@sha256:6d43704baacd1bfbe7c295d7f13079d5d8104ed33568873133f8fc69980419df';
const havePythonImage =
  spawnSync('podman', ['image', 'exists', PYTHON_IMAGE], { stdio: 'ignore' }).status === 0;

describe.skipIf(!havePythonImage)('python3 canary (real podman, real pinned image)', () => {
  const PROBE = `
import json, os, sys
status = dict(l.split(":\\t", 1) for l in open("/proc/self/status").read().splitlines() if ":\\t" in l)
def writable(p):
    try:
        open(os.path.join(p, "probe"), "w").close(); return True
    except OSError:
        return False
print(json.dumps({
    "outcome": "progress",
    "echo": json.load(sys.stdin),
    "uid": os.getuid(), "gid": os.getgid(),
    "cap_eff": status["CapEff"], "cap_bnd": status["CapBnd"],
    "no_new_privs": status["NoNewPrivs"],
    "tmp_writable": writable("/tmp"), "work_writable": writable("/work"),
    "root_writable": writable("/"),
}))
`;

  function realProc(cmd: string, args: string[], opts: ProcOpts = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.stderr.on('data', (d) => {
        err += d;
      });
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0
          ? resolve(out)
          : reject(new Error(`${cmd} exited ${code}: ${err.slice(0, 300)}`)),
      );
      child.stdin.on('error', () => {});
      if (opts.input !== undefined) child.stdin.write(opts.input);
      child.stdin.end();
    });
  }

  it('runs the work unit as an unprivileged user with no capabilities', {
    timeout: 120_000,
  }, async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args, opts) => {
        if (cmd === 'git') {
          if (args[0] === 'checkout' && opts?.cwd) {
            // As a restrictive umask would leave it.
            await mkdir(path.join(opts.cwd, 'probe'), { mode: 0o700 });
            await writeFile(path.join(opts.cwd, 'probe', 'probe.py'), PROBE, { mode: 0o600 });
          }
          return '';
        }
        return realProc(cmd, args, opts);
      },
    });
    const res = await ex.execute(
      task({ code: { ...CODE, entrypoint: 'probe/probe.py', input: { n: 7 } } }),
    );
    expect(res.result).toMatchObject({
      echo: { n: 7 }, // stdin still reaches the program
      uid: 65534,
      gid: 65534,
      cap_eff: '0000000000000000',
      cap_bnd: '0000000000000000',
      no_new_privs: '1',
      tmp_writable: true, // scratch space still works for the unprivileged user
      work_writable: false, // the checkout is read-only
      root_writable: false,
    });
    expect(res.actual_cost_cents).toBe(0);
  });
});

describe('WorkUnitExecutor — output handling', () => {
  it('feeds the live target_state cursor into the container, overriding the static input', async () => {
    let seenInput = '';
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args, opts) => {
        if (cmd === 'podman' && args[0] === 'run') {
          seenInput = opts?.input ?? '';
          return '{"outcome":"progress","state_update":{"cursor":6000}}';
        }
        return '';
      },
    });
    // Spec pins n/budget/seed with cursor 0; the target's live state has advanced
    // the cursor. The driver must receive the advanced cursor, not the spec's 0.
    const t = task({ code: { ...CODE, input: { n: 8, budget: 3000, seed: 1, cursor: 0 } } });
    t.target_state = { cursor: 3000, best_gap: { fraction: '11/10' } };
    await ex.execute(t);
    expect(JSON.parse(seenInput)).toEqual({
      n: 8,
      budget: 3000,
      seed: 1,
      cursor: 3000, // state won — the search continues instead of restarting
      best_gap: { fraction: '11/10' },
    });
  });

  it('fails loudly on non-JSON script output', async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => (cmd === 'podman' && args[0] === 'run' ? 'garbage' : ''),
    });
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/non-JSON/);
  });
});

// Incident: 14 CPU chunk contributions rendered "(no summary)" on the public
// feed — the driver's JSON had the numbers but no `summary` string — and the
// rows needed a manual DB repair. A work-unit submit now always carries one.
describe('work-unit summary synthesis', () => {
  it('builds title + up to 4 shallow scalar fields, deterministically, in key order', () => {
    const result = {
      giant_fraction: 0.8,
      slimness_mean: 2.458,
      delta_n: -21,
      p_slim_gt_delta_n: 1,
      fifth_field: 99, // beyond the 4-field cap — never included
    };
    expect(synthesizeSummary('slim_sim n=1000 c=2', result)).toBe(
      'slim_sim n=1000 c=2 — giant_fraction: 0.8, slimness_mean: 2.458, delta_n: -21, p_slim_gt_delta_n: 1',
    );
  });

  it('skips arrays, nested objects, huge strings, and envelope keys', () => {
    const result = {
      outcome: 'progress', // envelope routing, not a headline
      state_update: { cursor: 5 },
      witnesses: [1, 2, 3],
      detail: { nested: true },
      blob: 'x'.repeat(500),
      status: 'ok',
      count: 7,
    };
    expect(synthesizeSummary('sweep', result)).toBe('sweep — status: ok, count: 7');
  });

  it('falls back to the bare title when the result has no headline scalars', () => {
    expect(synthesizeSummary('chunk 3/64', { rows: [[1]], deep: { a: 1 } })).toBe('chunk 3/64');
    expect(synthesizeSummary('chunk 3/64', 'not an object')).toBe('chunk 3/64');
    expect(synthesizeSummary('chunk 3/64', null)).toBe('chunk 3/64');
  });

  it('truncates cleanly at the cap', () => {
    const result = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [`really_long_field_name_number_${i}`, 1e15 + i]),
    );
    const s = synthesizeSummary(`a long chunk title ${'x'.repeat(120)}`, result);
    expect(s.length).toBeLessThanOrEqual(200);
    expect(s.endsWith('…')).toBe(true);
  });

  it('the executor synthesizes a summary when the driver emitted none', async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) =>
        cmd === 'podman' && args[0] === 'run'
          ? '{"giant_fraction": 0.8, "slimness_mean": 2.458, "delta_n": -21, "p_slim_gt_delta_n": 1}'
          : '',
    });
    const t = { ...task({ code: CODE }), title: 'slim_sim n=1000 c=2' };
    const res = await ex.execute(t);
    expect(res.summary).toBe(
      'slim_sim n=1000 c=2 — giant_fraction: 0.8, slimness_mean: 2.458, delta_n: -21, p_slim_gt_delta_n: 1',
    );
  });

  it('never overwrites a summary the driver produced itself', async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) =>
        cmd === 'podman' && args[0] === 'run' ? '{"summary": "driver said so", "gap": 1.1}' : '',
    });
    const res = await ex.execute(task({ code: CODE }));
    expect(res.summary).toBe('driver said so');
  });

  it('treats a whitespace-only driver summary as absent', async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) =>
        cmd === 'podman' && args[0] === 'run' ? '{"summary": "  ", "gap": 1.1}' : '',
    });
    const res = await ex.execute(task({ code: CODE }));
    expect(res.summary).toBe('wu — gap: 1.1');
  });
});

describe('WorkUnitExecutor runtime dispatch', () => {
  const ENTRYPOINT = 'example-conjecture/native-check/check.c';

  /** Mocks the real `git checkout` side effect: a manifest.json (and, for a
   * compiled runtime, the source file) landing next to the entrypoint in the
   * checkout dir — exactly what a real merged contribution provides. */
  function runWriting(manifest: unknown, calls: string[][]) {
    return async (cmd: string, args: string[], opts?: { cwd?: string; input?: string }) => {
      calls.push([cmd, ...args]);
      if (cmd === 'git' && args[0] === 'checkout' && opts?.cwd) {
        const entryDir = path.join(opts.cwd, path.dirname(ENTRYPOINT));
        await mkdir(entryDir, { recursive: true });
        await writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify(manifest));
        await writeFile(path.join(opts.cwd, ENTRYPOINT), '// stub — podman is mocked below');
        return '';
      }
      if (cmd === 'podman' && args[0] === 'run') {
        return '{"outcome":"progress","summary":"ok"}';
      }
      return '';
    };
  }

  it('dispatches to the gcc image and a compile-then-run command for c11-gcc', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: runWriting({ runtime: 'c11-gcc' }, calls),
    });
    await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toBeDefined();
    expect(run?.some((a) => a.startsWith('docker.io/library/gcc@sha256:'))).toBe(true);
    expect(run).toContain('sh');
    expect(run?.some((a) => a.includes('cc -O2 -std=c11') && a.includes(ENTRYPOINT))).toBe(true);
    expect(run?.some((a) => a.includes('&& /tmp/wu_bin'))).toBe(true);
    // never the python image for this runtime
    expect(run?.some((a) => a.includes('python'))).toBe(false);
  });

  it('still dispatches to python3 when the manifest says so explicitly', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: runWriting({ runtime: 'python3-stdlib' }, calls),
    });
    await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain('python3');
    expect(run).toContain(ENTRYPOINT);
    expect(run?.some((a) => a.startsWith('docker.io/library/python@sha256:'))).toBe(true);
  });

  it('falls back to python3-stdlib for an unrecognized runtime name', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: runWriting({ runtime: 'rust-nightly-unsandboxed' }, calls),
    });
    await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain('python3'); // unknown runtime never silently gets a wider sandbox
  });

  it('falls back to python3-stdlib for a prototype key like "constructor"', async () => {
    // `runtime in RUNTIMES` was true for every Object.prototype member, so these
    // passed the whitelist and then resolved to something that is not a
    // RuntimeConfig — throwing instead of falling back.
    for (const proto of ['constructor', 'toString', '__proto__']) {
      const calls: string[][] = [];
      const ex = new WorkUnitExecutor({
        allowedRepo: REPO,
        run: runWriting({ runtime: proto }, calls),
      });
      await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

      const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
      expect(run).toContain('python3');
      expect(run?.join(' ')).not.toContain('gcc');
    }
  });

  it('falls back to python3-stdlib when no manifest.json is present at all', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
      },
    });
    await ex.execute(task({ code: CODE })); // no checkout side effect -> empty dir
    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain('python3');
  });

  it('honors a per-runtime image override for c11-gcc without touching python', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      runtimeImages: { 'c11-gcc': `docker.io/example/pinned-gcc@sha256:${'ab'.repeat(32)}` },
      run: runWriting({ runtime: 'c11-gcc' }, calls),
    });
    await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));
    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain(`docker.io/example/pinned-gcc@sha256:${'ab'.repeat(32)}`);
  });

  it('single-quote-escapes an entrypoint path for the lean4 shell command too', async () => {
    const tricky = "lean/it's a dir/Check.lean";
    const calls: string[][] = [];
    const run = async (cmd: string, args: string[], opts?: { cwd?: string }) => {
      calls.push([cmd, ...args]);
      if (cmd === 'git' && args[0] === 'checkout' && opts?.cwd) {
        const entryDir = path.join(opts.cwd, path.dirname(tricky));
        await mkdir(entryDir, { recursive: true });
        await writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify({ runtime: 'lean4' }));
        return '';
      }
      return cmd === 'podman' && args[0] === 'run' ? 'ok\n__GIVEWORK_LEAN_EXIT__ 0\n' : '';
    };
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run });
    await ex.execute(task({ code: { ...CODE, entrypoint: tricky } }));
    const podmanRun = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    const shCmd = podmanRun?.at(-1) ?? '';
    expect(shCmd).toContain(`'lean/it'\\''s a dir/Check.lean'`);
  });

  it('single-quote-escapes an entrypoint path for the c11-gcc shell command', async () => {
    // isSafeRelPath already forbids '..', leading '/', backslashes and NUL, but a
    // segment may still contain shell metacharacters (spaces, quotes) — the sh -c
    // interpolation must not let that break out of the intended `cc ... && run` form.
    const tricky = "example-conjecture/it's a dir/check.c";
    const calls: string[][] = [];
    const run = async (cmd: string, args: string[], opts?: { cwd?: string }) => {
      calls.push([cmd, ...args]);
      if (cmd === 'git' && args[0] === 'checkout' && opts?.cwd) {
        const entryDir = path.join(opts.cwd, path.dirname(tricky));
        await mkdir(entryDir, { recursive: true });
        await writeFile(
          path.join(entryDir, 'manifest.json'),
          JSON.stringify({ runtime: 'c11-gcc' }),
        );
        return '';
      }
      return cmd === 'podman' && args[0] === 'run' ? '{"outcome":"progress"}' : '';
    };
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run });
    await ex.execute(task({ code: { ...CODE, entrypoint: tricky } }));
    const podmanRun = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    const shCmd = podmanRun?.at(-1) ?? '';
    expect(shCmd).toContain(`'example-conjecture/it'\\''s a dir/check.c'`);
  });
});

describe('lean4 runtime (the proof-checking rail)', () => {
  const ENTRYPOINT = 'lean/canary/Canary.lean';
  const MARKER = '__GIVEWORK_LEAN_EXIT__';

  /** Fake checkout that plants a lean4 manifest, and a podman run that prints
   * `transcript` — the compiler diagnostics plus the exit marker the real
   * container command emits. */
  function leanRun(transcript: string, calls: string[][]) {
    return async (cmd: string, args: string[], opts?: { cwd?: string }) => {
      calls.push([cmd, ...args]);
      if (cmd === 'git' && args[0] === 'checkout' && opts?.cwd) {
        const entryDir = path.join(opts.cwd, path.dirname(ENTRYPOINT));
        await mkdir(entryDir, { recursive: true });
        await writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify({ runtime: 'lean4' }));
        return '';
      }
      return cmd === 'podman' && args[0] === 'run' ? transcript : '';
    };
  }

  it('dispatches to the pinned lean image with the ENTRYPOINT reset and a lean command', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run: leanRun(`\n${MARKER} 0\n`, calls) });
    await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain(LEAN4_IMAGE);
    expect(LEAN4_IMAGE).toMatch(/^docker\.io\/leanprovercommunity\/lean4@sha256:[0-9a-f]{64}$/); // digest-pinned, never a tag
    // The image bakes ENTRYPOINT ["/bin/bash","-l"], which would swallow our
    // `sh` — the invocation must reset it.
    const entryFlag = run?.indexOf('--entrypoint') ?? -1;
    expect(entryFlag).toBeGreaterThan(-1);
    expect(run?.[entryFlag + 1]).toBe('');
    // Same sandbox as every other runtime.
    expect(run).toContain('--network=none');
    expect(run?.some((a) => a.endsWith(':/work:ro'))).toBe(true);
    expect(run).toContain('--cap-drop=ALL');
    expect(run).toContain('--security-opt=no-new-privileges');
    // The image's own unprivileged `lean` account (uid 1000): elan's toolchain
    // lives in its home and does not start under any other uid.
    expect(run).toContain('--user=1000:1000');
    // Single-file `lean` on the pinned entrypoint, diagnostics captured, exit
    // code carried by the marker (the sh must exit 0 on a red build).
    const shCmd = run?.at(-1) ?? '';
    expect(run).toContain('sh');
    expect(shCmd).toContain(`lean '${ENTRYPOINT}' 2>&1`);
    expect(shCmd).toContain(MARKER);
  });

  it('green build: terminal candidate_solution carrying the machine verdict, 0 cents', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run: leanRun(`\n${MARKER} 0\n`, calls) });
    const res = await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    expect(res.outcome).toBe('candidate_solution');
    expect(res.result).toMatchObject({
      proof_checker: 'lean4',
      proof_checked: true,
      exit_code: 0,
      entrypoint: ENTRYPOINT,
    });
    expect(res.summary).toMatch(/PASSED/);
    expect(res.actual_cost_cents).toBe(0); // CPU donation
    expect(res.raw_usage).toMatchObject({ workunit: true, runtime: 'lean4' });
    expect(res.artifact).toBeUndefined(); // nothing to correct
  });

  it('red build: verdict false, compiler output preserved in result AND hydration artifact', async () => {
    const diagnostics =
      `${ENTRYPOINT}:1:42: error: tactic 'decide' proved that the proposition\n` +
      `  1 + 1 = 3\nis false`;
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: leanRun(`${diagnostics}\n\n${MARKER} 1\n`, calls),
    });
    const res = await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    expect(res.outcome).toBe('candidate_solution'); // terminal: verification records the failure
    expect(res.result).toMatchObject({
      proof_checker: 'lean4',
      proof_checked: false,
      exit_code: 1,
    });
    expect((res.result as { compiler_output: string }).compiler_output).toContain(
      "tactic 'decide' proved",
    );
    // The correction-context channel: `compiler_output` is the key checkoutTask
    // hydrates (like validation_errors), so the next agent sees the exact errors.
    expect(res.artifact).toMatchObject({ proof_checker: 'lean4', exit_code: 1 });
    expect((res.artifact as { compiler_output: string }).compiler_output).toContain('error:');
    expect(res.summary).toMatch(/FAILED/);
    expect(res.summary).toContain("error: tactic 'decide'");
    expect(res.actual_cost_cents).toBe(0);
  });

  it('a sorried proof can NEVER pass, even though lean exits 0 on the warning', async () => {
    // Verified against the pinned image: `sorry` is a warning, exit code 0 —
    // without this check a one-line `by sorry` would auto-accept the claim.
    const transcript = `${ENTRYPOINT}:1:8: warning: declaration uses 'sorry'\n\n${MARKER} 0\n`;
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({ allowedRepo: REPO, run: leanRun(transcript, calls) });
    const res = await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    expect(res.result).toMatchObject({ proof_checked: false, exit_code: 0, incomplete: 'sorry' });
    expect(res.summary).toMatch(/sorry/);
    expect(res.artifact).toMatchObject({ proof_checker: 'lean4' }); // still correction context
  });

  it('a transcript with no exit marker is a process failure, not a red build', async () => {
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: leanRun('half a line and then', calls),
    });
    await expect(ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }))).rejects.toThrow(
      /no exit marker/,
    );
  });

  it('a timed-out check is salvaged as a progress contribution, never silently released', async () => {
    const calls: string[][] = [];
    const base = leanRun('', calls);
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args, opts) => {
        if (cmd === 'podman' && args[0] === 'run') {
          calls.push([cmd, ...args]);
          throw new Error('podman timed out after 100ms'); // execProc's timeout shape
        }
        return base(cmd, args, opts);
      },
    });
    const res = await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));

    // The donated CPU time ends in a recorded artifact — the invariant.
    expect(res.outcome).toBe('progress');
    expect(res.timed_out).toBe(true);
    expect(res.result).toMatchObject({ timed_out: true, runtime: 'lean4' });
    expect(res.summary).toMatch(/timed out/);
    expect(res.actual_cost_cents).toBe(0);
    expect(res.raw_usage).toMatchObject({ workunit: true, runtime: 'lean4', timed_out: true });
    // The container that outlived the killed client is still reaped.
    expect(calls.some((c) => c[0] === 'podman' && c[1] === 'rm' && c[2] === '-f')).toBe(true);
  });

  it('a timed-out python work unit still throws (salvage is per-runtime opt-in)', async () => {
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      run: async (cmd, args) => {
        if (cmd === 'podman' && args[0] === 'run') throw new Error('podman timed out after 100ms');
        return '';
      },
    });
    // No manifest -> python3-stdlib: the long-standing release-on-failure path.
    await expect(ex.execute(task({ code: CODE }))).rejects.toThrow(/timed out/);
  });

  it('honors a per-runtime image override for lean4', async () => {
    const override = `docker.io/example/pinned-lean@sha256:${'cd'.repeat(32)}`;
    const calls: string[][] = [];
    const ex = new WorkUnitExecutor({
      allowedRepo: REPO,
      runtimeImages: { lean4: override },
      run: leanRun(`\n${MARKER} 0\n`, calls),
    });
    await ex.execute(task({ code: { ...CODE, entrypoint: ENTRYPOINT } }));
    const run = calls.find((c) => c[0] === 'podman' && c[1] === 'run');
    expect(run).toContain(override);
  });
});
