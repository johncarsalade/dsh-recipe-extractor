// Prepare a release: validate the requested version, bump package.json, and
// regenerate package-lock.json. Git state checks must pass before anything is
// written. Usage: node scripts/release-prepare.mjs <version>
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { compare, gt, parse } from 'semver'

const raw = process.argv[2]?.trim() ?? ''
const run = (cmd, args) => {
  const result = spawnSync(cmd, args, { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${result.stderr.trim()}`)
  }
  return result.stdout.trim()
}

// 1. Version shape — fail before touching the repository.
const parsed = parse(raw)
if (!parsed) throw new Error(`invalid SemVer: ${raw}`)
if (parsed.prerelease.length > 0) throw new Error(`prerelease versions are not allowed: ${raw}`)
if (parsed.build.length > 0) throw new Error(`build metadata is not allowed: ${raw}`)
const version = parsed.version // canonical: a typed "v" or "=" is normalized away

// 2. Repository state.
run('git', ['fetch', '--quiet', 'origin', 'main'])
const head = run('git', ['rev-parse', 'HEAD'])
const main = run('git', ['rev-parse', 'origin/main'])
if (head !== main) throw new Error('HEAD must be the tip of origin/main to release')
if (run('git', ['status', '--porcelain']) !== '') throw new Error('the working tree must be clean')

// 3. Must be strictly newer than the latest tag. The CI checkout uses
// fetch-depth 0, so the full tag list is available locally; filter it through
// semver so stray non-semver tags never skew the selection.
const latest = run('git', ['tag'])
  .split('\n')
  .filter(Boolean)
  .map((name) => name.replace(/^v/, ''))
  .filter((name) => parse(name) !== null)
  .sort(compare)
  .at(-1)
if (!latest) throw new Error('no semver tags found in the repository')
if (!gt(version, latest)) {
  throw new Error(`${version} must be strictly newer than the latest tag v${latest}`)
}

// 4. The version must not already exist in the market index.
const index = JSON.parse(readFileSync('index.json', 'utf8'))
const entry = index.plugins.find((p) => p.name === JSON.parse(readFileSync('package.json', 'utf8')).name)
if (entry?.versions?.some((v) => v.version === version)) {
  throw new Error(`${version} already exists in index.json`)
}

// 5. Bump package.json and regenerate the lockfile.
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
pkg.version = version
writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n')
run('npm', ['install', '--package-lock-only', '--ignore-scripts'])
console.log(`package.json and package-lock.json bumped to ${version}`)
