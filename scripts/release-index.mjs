// Upsert a version pinned to the given commit into the plugin market index
// (format 1). Usage: node scripts/release-index.mjs <version> <commit>
import { readFileSync, writeFileSync } from 'node:fs'

const version = process.argv[2]
const commit = process.argv[3]
if (!version || !commit) throw new Error('usage: node scripts/release-index.mjs <version> <commit>')

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const index = JSON.parse(readFileSync('index.json', 'utf8'))
const entry = index.plugins?.find((p) => p.name === pkg.name)
if (!entry) throw new Error(`no plugin entry for ${pkg.name} in index.json`)

const versionEntry = {
  version,
  publishTimestamp: Math.floor(Date.now() / 1000),
  source: {
    type: 'git',
    url: 'https://github.com/johncarsalade/dsh-recipe-extractor',
    commit,
  },
  engines: { dsh: pkg.engines.dsh },
}

const existing = entry.versions.find((v) => v.version === version)
if (existing) Object.assign(existing, versionEntry)
else entry.versions.unshift(versionEntry)

writeFileSync('index.json', JSON.stringify(index, null, 2) + '\n')
console.log(`index.json: upserted version ${version} pinned to ${commit}`)
