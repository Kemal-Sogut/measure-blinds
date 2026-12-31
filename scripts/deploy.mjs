// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Interactive Cloudflare deploy — asks which apps to ship, then runs
 * `npx wrangler deploy` inside each chosen `apps/<name>` directory.
 *
 * Responsibility: be the one root-level entry point for MANUAL deploys, so nobody
 * has to `cd` into an app or remember which ones need a build first. Normal
 * deploys need no command: Cloudflare Workers Builds ships both apps when `main`
 * changes (AI_GUIDELINES.md §12). Use this for an API change that must be live
 * before its PR merges, or in an emergency.
 *
 *     pnpm run deploy:apps            # prompts with a numbered list
 *     pnpm run deploy:apps web api    # skips the prompt
 *
 * Behaviour:
 * - **Discovery.** An app is deployable when `apps/<name>/wrangler.toml` exists;
 *   adding a new Worker under `apps/` makes it appear here with no edits.
 * - **Build first.** If the app's `package.json` has a `build` script it runs
 *   (`pnpm run build`) before deploying. `apps/web` serves `./dist` as static
 *   assets, so deploying without a build would ship a stale or missing bundle.
 *   `apps/api` has no build script — wrangler bundles `src/index.ts` itself.
 * - **Sequential, fail-fast.** Apps deploy one at a time with inherited stdio
 *   (wrangler's own prompts and login flow keep working); the first failure
 *   stops the run and exits non-zero, so a broken API never ships half a release.
 *
 * - **Preflight.** Before deploying, the tree must be clean, contain the latest
 *   `origin/main` and be pushed to GitHub, and type check, both test suites and
 *   the web linter must pass. `--skip-preflight` bypasses this.
 *
 * Uses Node built-ins only — no dependency to install before you can deploy.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APPS_DIR = join(ROOT, 'apps');

/**
 * Lists every app under `apps/` that has a `wrangler.toml`, with the Worker
 * name read from it (shown in the prompt so "web" vs "measure-blinds" is clear).
 *
 * @returns {{ name: string, dir: string, worker: string, hasBuild: boolean }[]}
 *   Deployable apps sorted by directory name.
 */
function discoverApps() {
  return readdirSync(APPS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(APPS_DIR, entry.name, 'wrangler.toml')))
    .map((entry) => {
      const dir = join(APPS_DIR, entry.name);
      const toml = readFileSync(join(dir, 'wrangler.toml'), 'utf8');
      const worker = toml.match(/^name\s*=\s*["']([^"']+)["']/m)?.[1] ?? '?';
      const pkgPath = join(dir, 'package.json');
      const scripts = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, 'utf8')).scripts ?? {} : {};
      return { name: entry.name, dir, worker, hasBuild: Boolean(scripts.build) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Turns the user's answer into a list of apps. Accepts numbers or names,
 * separated by commas or spaces, plus `a`/`all`.
 *
 * @param {string} answer Raw input, e.g. `"1,2"`, `"web api"`, `"all"`.
 * @param {ReturnType<typeof discoverApps>} apps The discovered apps, in prompt order.
 * @returns {ReturnType<typeof discoverApps> | null} Chosen apps in prompt order
 *   (duplicates collapsed), or `null` if any token matched nothing.
 */
function parseSelection(answer, apps) {
  const tokens = answer.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.some((t) => t === 'a' || t === 'all')) return apps;
  const picked = new Set();
  for (const token of tokens) {
    const byIndex = /^\d+$/.test(token) ? apps[Number(token) - 1] : undefined;
    const app = byIndex ?? apps.find((candidate) => candidate.name === token);
    if (!app) return null;
    picked.add(app);
  }
  return apps.filter((app) => picked.has(app));
}

/**
 * Prints the numbered app list and asks until the answer parses.
 *
 * @param {ReturnType<typeof discoverApps>} apps Apps to offer.
 * @returns {Promise<ReturnType<typeof discoverApps>>} The confirmed selection.
 */
async function promptForApps(apps) {
  console.log('\nWhich apps do you want to deploy?\n');
  apps.forEach((app, i) => console.log(`  ${i + 1}) ${app.name.padEnd(8)} → ${app.worker}`));
  console.log('  a) all\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const selection = parseSelection(await rl.question('Select (e.g. 1,2 or web api): '), apps);
      if (selection) return selection;
      console.log('  Not recognised — use the numbers or names above, or "a" for all.');
    }
  } finally {
    rl.close();
  }
}

/**
 * Runs a command in `cwd` with the terminal attached, resolving on exit 0.
 *
 * @param {string} command Executable (`pnpm`, `npx`).
 * @param {string[]} args Arguments.
 * @param {string} cwd Working directory — the app's folder.
 * @returns {Promise<void>} Rejects with the exit code when the command fails.
 */
function run(command, args, cwd) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolvePromise() : reject(new Error(`${command} ${args.join(' ')} exited with ${code}`)),
    );
  });
}

/**
 * Runs a git command at the repo root and returns its trimmed output.
 *
 * @param {string[]} args Arguments after `git`.
 * @returns {string} stdout. Throws when git exits non-zero.
 */
function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

/**
 * Refuses to deploy code that is stale, uncommitted, unpushed or unchecked.
 *
 * A deploy ships whatever is on disk, and a stale local `main` has twice
 * rolled production back. So before any `wrangler deploy`:
 *   1. the working tree must be clean;
 *   2. `HEAD` must contain everything on `origin/main` (fetched now);
 *   3. `HEAD` must be on GitHub, so what is live can always be found again;
 *   4. type check, both test suites and the web linter must pass.
 *
 * A pushed feature branch is allowed for the API because API changes ship
 * BEFORE their PR merges: merging deploys the web app. The web app itself
 * must be exactly `origin/main`.
 *
 * Any failure throws; `main()` reports it with nothing deployed.
 * `--skip-preflight` bypasses everything, for an emergency such as
 * redeploying a known-good earlier commit, and prints a warning.
 *
 * @param {Set<string>} flags The `--…` arguments given on the command line.
 * @param {ReturnType<typeof discoverApps>} selection The apps about to ship.
 * @returns {Promise<void>}
 */
async function preflight(flags, selection) {
  if (flags.has('--skip-preflight')) {
    console.warn('\n⚠ Preflight skipped (--skip-preflight): deploying the working tree as it is.');
    return;
  }

  if (git(['status', '--porcelain'])) {
    throw new Error('the working tree has uncommitted changes. Commit them first.');
  }

  await run('git', ['fetch', '--quiet', 'origin'], ROOT);
  const head = git(['rev-parse', 'HEAD']);
  const remoteMain = git(['rev-parse', 'origin/main']);
  const missing = Number(git(['rev-list', '--count', 'HEAD..origin/main']));
  if (missing > 0) {
    throw new Error(
      `this checkout is ${missing} commit(s) behind origin/main and would roll production back. ` +
        'Update it first (on main: "git pull").',
    );
  }
  if (!git(['branch', '--remotes', '--contains', head])) {
    throw new Error(`commit ${head.slice(0, 7)} is not on GitHub. Push the branch first.`);
  }
  if (head !== remoteMain && selection.some((app) => app.name === 'web')) {
    throw new Error('the web app is deployed only from origin/main. Merge the branch; that deploys it.');
  }

  console.log('\n━━ preflight: type check, tests, lint ━━');
  await run('pnpm', ['check'], ROOT);
  await run('pnpm', ['--filter', 'api', 'test'], ROOT);
  await run('pnpm', ['--filter', 'web', 'test'], ROOT);
  await run('pnpm', ['--filter', 'web', 'lint'], ROOT);
}

async function main() {
  const apps = discoverApps();
  if (apps.length === 0) {
    console.error('No apps with a wrangler.toml found under apps/.');
    process.exit(1);
  }

  const cliArgs = process.argv.slice(2);
  // `--…` arguments are options for this script; everything else names an app.
  const flags = new Set(cliArgs.filter((arg) => arg.startsWith('--')));
  const names = cliArgs.filter((arg) => !arg.startsWith('--'));
  const unknownFlag = [...flags].find((flag) => flag !== '--skip-preflight');
  if (unknownFlag) {
    console.error(`Unknown option "${unknownFlag}". The only option is --skip-preflight.`);
    process.exit(1);
  }
  const selection = names.length ? parseSelection(names.join(' '), apps) : await promptForApps(apps);
  if (!selection) {
    console.error(`Unknown app in "${names.join(' ')}". Available: ${apps.map((a) => a.name).join(', ')}`);
    process.exit(1);
  }

  await preflight(flags, selection);

  for (const app of selection) {
    console.log(`\n━━ ${app.name} (${app.worker}) ━━`);
    if (app.hasBuild) await run('pnpm', ['run', 'build'], app.dir);
    await run('npx', ['wrangler', 'deploy'], app.dir);
  }
  console.log(`\n✓ Deployed: ${selection.map((a) => a.name).join(', ')}`);
}

main().catch((error) => {
  console.error(`\n✗ Deploy stopped: ${error.message}`);
  process.exit(1);
});
