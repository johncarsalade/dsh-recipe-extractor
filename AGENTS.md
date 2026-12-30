# AGENTS.md — guidance for AI agents working on this plugin

This is the **recipe-extractor** DeepSeek Harness bundle (`@johncarsalade/dsh-recipe-extractor`).
It extracts recipes from Xiaohongshu (RedNote) links, web pages, and pasted text, reconciles
them with the main agent, and writes Paprika-importable YAML files.

Keep this file updated whenever a rule, tool, or decision below changes.

## Repository layout

| File | Purpose |
| --- | --- |
| `index.js` | Host plugin: all tools (no `@deepseek-ai/*` imports — services via `ctx` only) |
| `SKILL.md` | The `recipe-extractor` skill: orchestration rules the main agent follows (read at apply time) |
| `cordis.patch.yml` | Bundle patch: two rows — `recipe-extractor` (the subpath plugin `@johncarsalade/dsh-recipe-extractor/extractor`, metadata in `extractor/locale/`) and `image-tools` (entry id distinct from the fork's `dsh-plugin-image-tools` so the rows never merge; mounted from our npm dependency, see Relations) |
| `package.json` | Bundle manifest (`dsh.bundle`), exports, files |
| `README.md` | Human docs; keep in sync with tool changes |
| `icon.svg` | Plugin icon: Tabler `pepper` outline (MIT, see `docs/THIRD_PARTY_NOTICES.md`), recolored `#BF381E` in a 36×36 viewBox |
| `extractor/locale/*.json` | Subpath-row metadata: the SHORT description shown in the detail page's Components section |
| `docs/tools.md` | Canonical tool reference (complete inventory) — linked from the README |
| `docs/DETAIL.md` + `docs/preview.svg` | Bundle detail page: one feature image with alt text |

## Hard rules (established with the user — do not change without asking)

- **Ground truth: never invent.** Every fact must come from the collected evidence
  (title, description, SRT, ASR, OCR, page text). Missing values stay missing.
  Rewording/reorganizing is allowed; adding or changing facts is not.
- **Source language is preserved** — no translation, no unit conversion. Exceptions:
  temperatures are normalized to dual units `425°F/220°C` (round to nearest 5; fan-forced
  values appended in the recipe's language when the recipe mentions them), and non-English
  recipe names become `Original (English)` (use a provided clean English name; web-search
  only when none is provided or the provided one is a sentence; never invent).
- **YAML standard (enforced by `recipe_write_paprika_yaml`):** fixed field order
  `name → servings → source → source_url → prep_time → cook_time → photo → notes →
  ingredients → directions`; steps renumbered, restarting per `# Header` section
  (blank line before every header except the first line of the directions); ingredient
  group headers end with `:` with a blank line before each section; notes numbered when
  multiple, plain when single; difficulty/rating/nutritional_info/categories accepted
  but **never written**; an existing filename asks the user (via the approval
  service) for permission to replace — denied/unavailable means the tool fails
  without writing, and `-2`/`-3` suffixes no longer exist; optional `photo:` via
  `photoPath` (base64, ≤2.5 MB).
- **Secrets live in the DSH credential store** (`~/.dsh/.credentials.yaml`), never in
  config or chat: `RECIPE_EXTRACTOR_APIFY_TOKEN` (the web flow's `recipe_fetch_web_text` only),
  `RECIPE_EXTRACTOR_OPENROUTER_API_KEY`, `RECIPE_EXTRACTOR_BROWSER_USE_API_KEY` (optional;
  dual units soft-skip without it).
- **Fail fast** — no silent fallbacks. `recipe_fetch_web_text` throws on any Apify error
  and the skill reports it to the user without improvising alternatives.
- **RedNote is fully local (yt-dlp), no MCP row**: `recipe_rednote_info` resolves the
  share link (the redirect's `Location` carries the item id + `xsec_token`), fetches the
  note via yt-dlp (our only HTTP client that passes RedNote's TLS gate), returns the
  common evidence, and the page's `__INITIAL_STATE__` is parsed only for the subtitle
  tracks (`source` → `zh-CN` rule). Video choice: the pre-transcode "direct" stream when
  present, else the HD transcode. Only share links (`xhslink.cn` / `xhslink.com`) are
  supported — keep it simple.
- **Photo card language:** the agent writes the question and option labels in the
  language of the conversation.
- **Casing**: recipe titles in title case per the language's native convention (English
  major-word casing; French-style first word + proper nouns; German nouns; CJK unchanged;
  dual titles case each side independently, English side always title case). Headers
  (ingredient groups + `#` step sections) in sentence case with proper nouns and note
  labels preserved.
- **Dual units (web only)**: both systems always come from the site itself — never
  converted by us. The fetched text's ingredient lines are the BASE (primary source);
  `recipe_browser_dual_units` only supplies the toggled system as the alternate. Pair by
  name greedily in display order (the base's headers anchor; duplicates disambiguated by
  order); unmatched rows are discarded; **wholesale gate** — if not nearly all base lines
  pair, discard all alternates (single-system). Metric base: alternate in parentheses.
  Imperial base: alternate is the site's metric primary; unpaired lines get computed
  metric from `recipe_canonicalize_ingredients` (Option A). Failures soft-skip with a reason.

## Tool inventory

The complete tool inventory lives in [`docs/tools.md`](docs/tools.md). Read `docs/tools.md` when writing or changing tools, the skill, or documentation that mentions them.

## Relations to other plugins

- **`@johncarsalade/dsh-plugin-image-tools`** (user's fork, published on npm): declared in
  `package.json` as an **exact registry dependency** (`0.7.6-ours.4` — git specs are
  blocked in subdependencies by pnpm 11's `blockExoticSubdeps` default, registry deps are
  not). Our patch mounts the `image-tools` row, so a single-command install of
  this bundle provides both rows; the row resolves from our bundle's installed dependency.
  Coupling remains by tool name in SKILL.md prose only — our code never imports it.
  **Dev profile (0.4.0-rc.1):** the loader resolves our `image-tools` row's dependency
  from the profile's `node_modules`, so the fork is installed as a **dependency only** —
  never composed alongside this bundle, or both rows mount the same module and the
  duplicate `/dsh-plugin-image-tools` web route kills the entry. (The entry ids stay
  distinct: our `image-tools` vs the fork's `dsh-plugin-image-tools`.) In production
  (git/npm install) our row resolves the dependency from the bundle's own tree and
  registers the same tools, so users install **either** this bundle **or** the fork
  bundle, never both. To bump the fork: publish a new `-ours.N` to npm, update the pin
  here, and reload this bundle.
  **Verified end-to-end (2026-12-24, v1.0.1):** a store install of this bundle alone fetches
  the npm sub-dependency, mounts the `image-tools` row, and the fork's *client* module loads
  too — the photo cards render without the fork bundle being composed.
- **No MCP row anymore**: RedNote was migrated off the Apify MCP client entirely — the
  `apify-mcp` row is removed from `cordis.patch.yml`. RedNote now uses local yt-dlp
  (`recipe_rednote_info`, direct stream preferred) and YouTube uses `recipe_youtube_info`
  + `recipe_youtube_download` (≤1080p short side, merged mp4). Subtitle selection (shared
  video rule): creator/original subtitles first, then auto tracks in the video's own
  language — RedNote: `source` → `zh-CN` → empty; YouTube: manual `subtitles` →
  `automatic_captions` matching the `language` field → empty. Apify remains ONLY for the
  web flow: `recipe_fetch_web_text` calls the Apify REST API directly with
  `RECIPE_EXTRACTOR_APIFY_TOKEN`.

## Development workflow

1. **The GO gate:** never edit files or directories, and never run a command that changes anything, before the user gives an explicit **GO**. Present the plan for review first; the user and the agent go back and forth until the approach is agreed, and only then does the implementation start.
2. Edit files in the workspace bundle directory (the profile install is a **link**).
3. `node --check index.js` (and `client.js` if present) before deploying.
4. Redeploy (0.3.0-rc.1, link install): after editing, reload via
   `plugin_manager set_plugin` on the `include:recipe-extractor` entry with `enabled: true`
   (the documented in-place reload), or restart the app — the link picks up the on-disk
   files. Avoid `remove_bundle` and hand-editing the profile's `package.json` (its pnpm
   operations rewrite `dsh.profile.bundles` and can drop the bundle from the composition).
5. Test against the known regression pages: recipetineats antipasto-chickpea-salad
   (photos retained) and joshuaweissman tonkatsu (related-recipe column rejected).
6. Update `README.md` (and this file) in the same change.
7. **Commit message:** when the agent provides a commit message — at the end of an implementation phase, or whenever the user asks for one — it must first review the current uncommitted git changes (`git status` and the actual diffs) and base the message on those changes: a `<type>: <description>` subject per logical change following the Conventional Commits specification (https://www.conventionalcommits.org/en/v1.0.0/#specification), with body bullets as needed, so each commit captures one logical change. The user may not commit right away and may keep implementing, so never rely on memory of what was changed — always inspect the working tree as it is now.

## Releases

One-click release automation (`.github/workflows/release.yml`, dispatch with the version
to release, e.g. `1.1.0` — a leading `v` is normalized away):

1. **prepare job:** validates the version (strictly newer than the latest tag, not already
   in `index.json`, clean `main` at HEAD), bumps `package.json` and the lockfile, commits
   `chore(release): bump the version to x.y.z`, creates the annotated tag `v<x.y.z>` (bot
   tagger), and pushes both to `main`.
2. **release job:** upserts the version into `index.json` pinned to the **tag's target
   commit** (never HEAD), validates it with the official
   `@deepseek-ai/dsh-plugin-market-index` parser resolved from `engines.dsh`, pushes the
   index to `main`, generates the release notes with git-cliff (`--latest`), and creates
   the GitHub release (bot-authored).
3. **The tag is the anchor:** a re-run releases from the exact tagged point — the prepare
   job reuses an existing tag and skips the bump, and the release job's steps are
   idempotent. To do a release over after a mistake, delete the tag manually
   (`git push origin :refs/tags/v<x.y.z>`) and re-run the workflow.
4. The workflow fails loudly and never overwrites: diverged or dirty state, duplicate
   versions, and existing tags or releases stop before publishing.

## Work files layout (run-scoped staging)

Every extraction writes into its own run under `<tempDir>/runs/` (`<slug>-<YYYYMMDD-HHMMSS>`,
created without `recursive` so a same-second collision fails loudly instead of mixing files):

```
runs/<slug>-<ts>/
├── page.dump                  # RedNote page
├── <host-slug>.md             # web text
├── <track>.subtitles.txt      # video flows
├── media/                     # the source's own files: video.mp4, cover.jpg, audio.wav
├── ocr/                       # OCR pipeline: even-spread sampling for text judging
│   ├── video-frames/          # frames the OCR model reads
│   └── sheets/                # 4×4 contact sheets for OCR judging (disposable)
└── photos/                    # photo pipeline: everything the card consumes/produces
    ├── video-frames/          # frames sampled for the photo card (head/tail windows)
    ├── collected/             # web harvest + digests.json (re-run prepare from disk)
    ├── candidates/            # the final card: candidate-1..5.jpg
    └── previews/              # ranking downscales (disposable)
```

`runDir` is returned by the first tool in each flow and threaded as `workDir` into the
later tools. `.meta/` (plugin state) and `recipes/` (deliverables) live outside `runs/`
and are never pruned. Old flat files from before this layout stay untouched.

## Config defaults (plugin row config)

`asrModel` qwen/qwen3-asr-1.7b · `ocrModel` perceptron/perceptron-mk1 ·
`photoModel` qwen/qwen4-35b-a3b (photo ranking) ·
`photoParallel` 8 (first-round ranking chunks in parallel waves; latency-routed via `provider.sort: latency`) ·
`ytDlpPath` yt-dlp ·
`tempDir` .recipe-extractor · `outputDir` recipes · `cleanupKeep` 3 (runs kept by `recipe_cleanup_runs`) · `photoMaxSize` 1600 ·
`photoMaxCount` 5 (thumbnail + up to 4 more) · `photoQuality` 3 · `ffmpegPath` ffmpeg · `ffprobePath` ffprobe ·
`frameScale` 1280 · `sheetScale` 480 · `browserUseBaseUrl` https://api.browser-use.com ·
`browserUseModel` bu-4.0-mini · `browserUseReasoning` low · `browserUseMaxWaitSec` 240 ·
`browserUseEnabled` true · `browserUseProxyCountryCode` null (direct; retries once via `us` on failure).

## Backlog (user may revisit)

- Invariant test script for the photo pipeline (pure-logic unit tests + a fixture smoke check).
- Re-run the web photo regression pages (recipetineats antipasto-chickpea-salad, joshuaweissman tonkatsu) after the pipeline refactor.
- DUP_DISTANCE as a config knob: declined by the user — keep as a constant.
