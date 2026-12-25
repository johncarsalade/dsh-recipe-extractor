// Upsert the tagged version into the plugin market index (format 1).
// Environment: GITHUB_REF_NAME (tag, e.g. v1.1.0), GITHUB_SHA (tag commit).
import { readFileSync, writeFileSync } from 'node:fs'

const tag = process.env.GITHUB_REF_NAME?.replace(/^v/, '')
const sha = process.env.GITHUB_SHA
if (!tag || !sha) throw new Error('GITHUB_REF_NAME and GITHUB_SHA are required')

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const index = JSON.parse(readFileSync('index.json', 'utf8'))
const entry = index.plugins?.find((p) => p.name === pkg.name)
if (!entry) throw new Error(`no plugin entry for ${pkg.name} in index.json`)

const versionEntry = {
  version: tag,
  publishTimestamp: Math.floor(Date.now() / 1000),
  source: {
    type: 'git',
    url: 'https://github.com/johncarsalade/dsh-recipe-extractor',
    commit: sha,
  },
  engines: { dsh: pkg.engines.dsh },
}

const existing = entry.versions.find((v) => v.version === tag)
if (existing) Object.assign(existing, versionEntry)
else entry.versions.unshift(versionEntry)

writeFileSync('index.json', JSON.stringify(index, null, 2) + '\n')
console.log(`index.json: upserted version ${tag} pinned to ${sha}`)
