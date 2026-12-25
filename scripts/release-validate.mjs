// Validate index.json with the official format-1 parser and the release
// invariants. Environment: GITHUB_REF_NAME (tag), GITHUB_SHA (tag commit).
import { readFileSync } from 'node:fs'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'

const tag = process.env.GITHUB_REF_NAME?.replace(/^v/, '')
const sha = process.env.GITHUB_SHA
if (!tag || !sha) throw new Error('GITHUB_REF_NAME and GITHUB_SHA are required')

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
const version = entry.versions.find((v) => v.version === tag)
if (!version) throw new Error(`index.json has no version entry for ${tag}`)
if (version.source?.commit !== sha) {
  throw new Error(`index commit ${version.source?.commit} != tag commit ${sha}`)
}
if (version.engines?.dsh !== pkg.engines.dsh) {
  throw new Error(`index engines.dsh ${version.engines?.dsh} != package.json ${pkg.engines.dsh}`)
}

console.log(`index.json valid for ${tag} at ${sha}`)
