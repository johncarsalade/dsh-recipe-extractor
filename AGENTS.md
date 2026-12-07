# AGENTS.md — guidance for AI agents working on this plugin

This is the **recipe-extractor** DeepSeek Harness bundle (`@local/dsh-recipe-extractor`).
It extracts recipes from Xiaohongshu (RedNote) links, web pages, and pasted text, reconciles
them with the main agent, and writes Paprika-importable YAML files.

Keep this file updated whenever a rule, tool, or decision below changes.

## Repository layout

| File | Purpose |
| --- | --- |
| `index.js` | Host plugin: all tools (no `@deepseek-ai/*` imports — services via `ctx` only) |
| `SKILL.md` | The `recipe-extractor` skill: orchestration rules the main agent follows (read at apply time) |
| `cordis.patch.yml` | Bundle patch: the `recipe-extractor` row, the `dsh-plugin-image-tools` row (declared dependency), and the `apify-mcp` MCP row (one server, two Apify actors: RedNote + YouTube scrapers) |
| `package.json` | Bundle manifest (`dsh.bundle`), exports, files |
| `README.md` | Human docs; keep in sync with tool changes |
| `icon.png` | Plugin icon (exact Paprika artwork, private use only) |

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
  but **never written**; collision → `-2`, `-3` suffixes; optional `photo:` via
  `photoPath` (base64, ≤2.5 MB).
- **Secrets live in the DSH credential store** (`~/.dsh/.credentials.yaml`), never in
  config or chat: `RECIPE_EXTRACTOR_APIFY_TOKEN` (RedNote + YouTube scrapers via the MCP row),
  `RECIPE_EXTRACTOR_OPENROUTER_API_KEY`, `RECIPE_EXTRACTOR_BROWSER_USE_API_KEY` (optional;
  dual units soft-skip without it), `RECIPE_EXTRACTOR_FASTSAVER_API_KEY` (YouTube 1080p
  downloads, 15 credits each).
- **Fail fast** — no silent fallbacks. `recipe_fetch_web_text` throws on any Apify error
  and the skill reports it to the user without improvising alternatives.
- **The apify-mcp MCP row is deliberately narrow** (scraper actors only, no `actors`
  category). Research actor schemas via public APIs / docs during development — never by
  re-widening the row casually.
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

- `recipe_download_media`, `recipe_probe_media`, `recipe_extract_audio`,
  `recipe_extract_frames` — media pipeline (ffmpeg, 16 kHz mono WAV, frames + contact sheets).
- `recipe_asr_transcribe` — OpenRouter `qwen/qwen3-asr-1.7b` via `/audio/transcriptions`
  (base64 `input_audio`, format `wav`).
- `recipe_ocr_frames` — OpenRouter `perceptron/perceptron-mk1`: judge contact sheets, then
  transcribe selected frames.
- `recipe_fetch_web_text` — Apify `web-fetch` via Apify REST; saves markdown to
  `.recipe-extractor/web/<host-slug>.md` and returns path + preview. Fail-fast.
- `recipe_browser_dual_units` — Browser Use Cloud API v4: the agent finds the unit toggle,
  returns ingredient ROWS (`{name, qtyDefault, qtyToggled}`, section headers skipped)
  under a strict copyist prompt (no conversion, no invention, identical values copied
  verbatim). The tool validates lightly (rows non-empty, ≥1 amount difference) and
  **soft-skips** with a `reason` on missing key / no toggle / API errors / timeout /
  validation failure. Direct connection by default
  (`browserUseProxyCountryCode: null`, cheaper traffic); a failed attempt retries once
  through the residential proxy (`us`, much pricier traffic but better at passing bot
  walls). Pairing and consolidation with the fetched text is the MAIN AGENT's job (see
  the dual-units rule). Web recipes only.
- `recipe_canonicalize_ingredients` — the canonical-line producer for EVERY recipe
  (RedNote, web, pasted, YouTube): metric-first output (`X g`
  solids, `X g / Y ml` liquids), originals verbatim in parentheses, typography
  canonicalization on every line (space before units, short tokens, en-dash ranges,
  unicode fractions, dot decimals). Liquids with no cup/Tbsp/tsp get a computed
  **Canadian** reference (250-ml cup, US Tbsp/tsp, quarter-family fractions, ≤2-component
  mixes, skip >4% off). Unit sizes come from `data/units.json` via prefix chains
  (`us:[us]`, `metric:[metric,us]`, `australian:[australian,metric,us]`); the convention
  is inferred from the lines' own dual-value pairs (cup≈237→us, cup≈250→metric-family,
  tbsp≈15→us/metric, tbsp≈20→australian; 250-ambiguity→metric; no votes→us). Bare
  "flour" → all-purpose; butter sticks = 115 g, plain butter only; oz/lb exact via
  `weight_grams`; conservative name matching (line must contain the full table alias,
  longest wins). The skill uses `merged` verbatim for every line.
  **Parked (user may revisit)**: `about 1 cup…` and can/jar counts are left as written
  for now — no parsing of qualifiers or packaged amounts.
- `recipe_collect_web_photos` — raw-HTML harvest (og:image, schema.org, `<img>`) with
  structural digests per candidate; URL canonicalization + dHash dedup.
- `recipe_prepare_photo_candidates` — vision ranking with digest-based rejection of
  related-recipe cards / branding / icons / screenshots; smart square crop, ≤1600 px,
  diversity guard; returns `candidate-N <- input image M`.
- `recipe_write_paprika_yaml` — canonical YAML writer (rules above).

## Relations to other plugins

- **`dsh-plugin-image-tools`** (user's fork): installed in the profile from the pinned
  GitHub tag (`github:johncarsalade/dsh-plugin-image-tools#v0.7.4-ours.2`), with the fork
  bundle's own row disabled; this bundle's patch row (`id: dsh-plugin-image-tools` in
  `cordis.patch.yml`) is the single enabled provider of the entry. The `dependencies`
  entry in `package.json` documents the coupling (link-installed bundle dependencies are
  not propagated into the profile in this DSH version). Coupling remains by tool name in
  SKILL.md prose only — our code never imports it, and `ask_user_choice` is always
  available. To bump the fork: release a new `-ours.N` tag, reinstall the profile bundle
  from the new tag via `plugin_manager` (`install_bundle github:…#v<tag>`), update the
  pin here, and redeploy this bundle.
  **Clean install (tested):** install this bundle, then `install_bundle
  github:johncarsalade/dsh-plugin-image-tools#v<tag>`, then `set_bundle
  dsh-plugin-image-tools enabled=false` (fork's row yields to our patch row), set
  credentials, restart. **Single-command (untested):** once this bundle is published
  to a Git repo, `install_bundle github:<you>/dsh-recipe-extractor#<tag>` should fetch
  the declared dependency automatically (no fork bundle entry); verify before relying
  on it.
- **`apify-mcp` row** (`@deepseek-ai/dsh-mcp-client`, scraper-only URL): ONE server
  serves BOTH Apify actors — `mcp__apify__zen-studio--rednote-note-detail-scraper` and
  `mcp__apify__streamers--youtube-scraper` — plus the auto-added run/dataset/abort
  helpers (comma-joined `tools=` query param; tested against the live MCP endpoint). The
  skill keeps one shared video workflow (scrape adapters + common core) so both sources
  evolve together. RedNote free-plan behavior: never request `downloadCovers`; the cover
  comes from `images[0].url_original` in the dataset item. YouTube: `ALWAYS_SUBTITLES`,
  `subtitlesLanguage: any`, plaintext; only the first `type === "user_generated"` track is
  used as evidence (auto-generated tracks are ignored).

## Development workflow

1. Edit files in the workspace bundle directory (the profile install is a **link**).
2. `node --check index.js` (and `client.js` if present) before deploying.
3. Redeploy with `plugin_manager`: `remove_bundle @local/dsh-recipe-extractor` then
   `install_bundle <absolute bundle dir>` — required to reload the module generation and
   the skill (the skill is read from SKILL.md at apply time).
4. Test against the known regression pages: recipetineats antipasto-chickpea-salad
   (photos retained) and joshuaweissman tonkatsu (related-recipe column rejected).
5. Update `README.md` (and this file) in the same change.

## Config defaults (plugin row config)

`asrModel` qwen/qwen3-asr-1.7b · `ocrModel` perceptron/perceptron-mk1 ·
`tempDir` .recipe-extractor · `outputDir` recipes · `frameIntervalSec` 3 · `maxFrames` 60 ·
`maxSheets` 3 · `maxOcrFrames` 12 · `maxAudioSeconds` 600 · `photoMaxSize` 1600 ·
`photoMaxCount` 4 · `photoQuality` 3 · `ffmpegPath` ffmpeg · `ffprobePath` ffprobe ·
`frameScale` 1280 · `sheetScale` 480 · `browserUseBaseUrl` https://api.browser-use.com ·
`browserUseModel` bu-4.0-mini · `browserUseReasoning` low · `browserUseMaxWaitSec` 240 ·
`browserUseEnabled` true · `browserUseProxyCountryCode` null (direct; retries once via `us` on failure).
