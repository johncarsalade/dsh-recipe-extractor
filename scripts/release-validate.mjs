// Validate index.json with the official format-1 parser and the release
// invariants. Usage: node scripts/release-validate.mjs <version> <commit>
import { readFileSync } from 'node:fs'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'

const version = process.argv[2]
const commit = process.argv[3]
if (!version || !commit) throw new Error('usage: node scripts/release-validate.mjs <version> <commit>')

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const index = JSON.parse(readFileSync('index.json', 'utf8'))

// Official format-1 validation (throws MarketIndexError on the first violation).
parseMarketIndex(
  index,
  'https://raw.githubusercontent.com/johncarsalade/dsh-recipe-extractor/main/index.json',
)

// Release invariants.
const entry = index.plugins.find((p) => p.name === pkg.name)
if (!entry) throw new Error(`index.json has no plugin entry for ${pkg.name}`)
const versionEntry = entry.versions.find((v) => v.version === version)
if (!versionEntry) throw new Error(`index.json has no version entry for ${version}`)
if (versionEntry.source?.commit !== commit) {
  throw new Error(`index commit ${versionEntry.source?.commit} != tag commit ${commit}`)
}
if (versionEntry.engines?.dsh !== pkg.engines.dsh) {
  throw new Error(`index engines.dsh ${versionEntry.engines?.dsh} != package.json ${pkg.engines.dsh}`)
}

console.log(`index.json valid for ${version} at ${commit}`)
