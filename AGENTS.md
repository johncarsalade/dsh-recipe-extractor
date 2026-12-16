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
| `cordis.patch.yml` | Bundle patch: only the `recipe-extractor` row, named as the subpath plugin `@local/dsh-recipe-extractor/extractor` (its own row metadata in `extractor/locale/`; image-tools comes from its own composed bundle) |
| `package.json` | Bundle manifest (`dsh.bundle`), exports, files |
| `README.md` | Human docs; keep in sync with tool changes |
| `icon.png` | Plugin icon (exact Paprika artwork, private use only) |
| `extractor/locale/*.json` | Subpath-row metadata: the SHORT description shown in the detail page's Components section |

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

- `recipe_rednote_info` — the local RedNote scraper: resolves the share link → canonical
  xiaohongshu.com URL with `xsec_token` → `--dump-single-json` (title/desc/full-res cover
  from `thumbnails[0]`/video formats, direct stream preferred) → `--write-pages` for the
  subtitle tracks (`source` → `zh-CN`); the page is saved as `page.dump` in a fresh run
  directory; returns `{title, description, coverImageUrl, videoUrl, videoWidth/Height/
  DurationSec, subtitleTrack, subtitleUrl, runDir}`.
- `recipe_youtube_info` — yt-dlp `--dump-single-json`: title, full description (inline,
  uncapped), thumbnail, videoId, duration, `language`; subtitle selection inside the tool
  (manual tracks first, then auto tracks matching the `language` field), returned as
  `subtitleTrack` (label) + `subtitleTrackUrl`.
- `recipe_subtitle_to_text` — the shared subtitle converter for BOTH video sources:
  url/path → cue-line text (one line per cue, timings stripped, consecutive duplicates
  collapsed), saved as `<workDir or fresh runDir>/<name>.subtitles.txt`; the agent reads the file.
- `recipe_youtube_download` — yt-dlp download, best ≤1080p short-side + audio merged to
  mp4, saved into `<workDir or fresh runDir>/media`; `videoId` (from `recipe_youtube_info`)
  names the output; fail-fast on missing binary or YouTube bot checks.
- `recipe_download_media` (plain fetch, no auth), `recipe_probe_media`, `recipe_extract_audio`,
  `recipe_extract_frames` — media pipeline (ffmpeg, 16 kHz mono WAV; frames with
  even-spread sampling: effective interval = max(`minIntervalSec`, span/`maxFrames`),
  optional `headSec`/`tailSec` windows merged on overlap). Downloads land in
  `<runDir>/media`; frames/sheets go to `<runDir>/video-frames` + `<runDir>/ocr-sheets`
  (both accept `workDir`, default a fresh run directory).
- `recipe_asr_transcribe` — OpenRouter `qwen/qwen3-asr-1.7b` via `/audio/transcriptions`
  (base64 `input_audio`, format `wav`). WAVs over ~24 MB are ffmpeg-split into ~9-minute
  segments, transcribed sequentially, and concatenated (no duration cap).
- `recipe_ocr_frames` — OpenRouter `perceptron/perceptron-mk1`: judge ALL contact sheets,
  then transcribe every selected frame (no caps); duplicate transcriptions are dropped by
  normalized text. Takes the `framesDir` (run dir) containing `video-frames/` + `ocr-sheets/`.
- `recipe_fetch_web_text` — Apify `web-fetch` via Apify REST; saves markdown as
  `<workDir or fresh runDir>/<host-slug>.md` and returns path + preview + `runDir`. Fail-fast.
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
  structural digests per candidate; URL canonicalization + dHash dedup; images land in
  `<workDir or fresh runDir>/photos/collected` and the digests are persisted as `digests.json`.
- `recipe_prepare_photo_candidates` — the simplified photo pipeline: dHash dedup
  (DUP_DISTANCE 10, parallel waves) → previews → champions ranking (chunks of 8,
  parallel waves of `photoParallel`, qwen/qwen4-35b-a3b latency-routed; reject/blurry/
  ranked/crops per chunk) → thumbnail prepended → ONE Finalize call on the top 12 that
  assembles the whole card (keeps distinct shots by angle/framing, whole-dish vs
  sliced/served are different scenes, drops overlay-bearing images, gives every kept
  image a crop excluding text/watermark/drawings, `protectedIndices` always kept
  (re-inserted after dedup, always leading the card);
  serving shots are DISCOVERED per chunk (each chunk returns its best sliced/plated
  shot, advanced through the rounds) and one must be on the card, enforced by inserting
  the best-ranked discovered serving shot right after the thumbnail; no forced
  backfill) → crop loop
  (largest square × zoom clamped 0.85–1, x/y or anchor/bias, ≤1600 px); outputs
  `<runDir>/photos/candidates/candidate-N.jpg` (previews in `photos/previews/`); the
  run comes from `workDir` or is derived from the first image path; returns
  `candidate-N <- input image M`.
- `recipe_cleanup_runs` — prunes old runs under `<tempDir>/runs/`, keeping the newest
  `keep` (default `cleanupKeep`); never touches `recipes/` or `.meta/`; returns deleted
  paths + freed bytes.
- `recipe_write_paprika_yaml` — canonical YAML writer (rules above).

## Relations to other plugins

- **`dsh-plugin-image-tools`** (user's fork): its own bundle, installed in the profile
  from the pinned GitHub tag (`github:johncarsalade/dsh-plugin-image-tools#v0.7.4-ours.2`)
  and composed directly via `dsh.profile.bundles` (0.3.0-rc.1 model: every bundle provides
  its own row — our bundle declares ONLY `recipe-extractor`). The `dependencies` entry in
  `package.json` documents the coupling and makes the plugin manager fetch the fork on
  install. Coupling remains by tool name in SKILL.md prose only — our code never imports
  it, and `ask_user_choice` is always available. To bump the fork: release a new `-ours.N`
  tag, reinstall the profile bundle from the new tag via `plugin_manager`
  (`install_bundle github:…#v<tag>`), update the pin here, and reload this bundle.
  **Install notes (0.3.0-rc.1):** the old "single enabled provider" arrangement (fork row
  disabled, our patch row providing the entry) is obsolete. Ensure the image-tools bundle
  is present in `dsh.profile.bundles`; a GitHub install of this bundle should fetch the
  declared dependency — whether it auto-adds it to the bundles list is UNVERIFIED, so the
  install docs must say "install the fork bundle too" until proven.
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

1. Edit files in the workspace bundle directory (the profile install is a **link**).
2. `node --check index.js` (and `client.js` if present) before deploying.
3. Redeploy (0.3.0-rc.1, link install): after editing, reload via
   `plugin_manager set_plugin` on the `include:recipe-extractor` entry with `enabled: true`
   (the documented in-place reload), or restart the app — the link picks up the on-disk
   files. Avoid `remove_bundle` and hand-editing the profile's `package.json` (its pnpm
   operations rewrite `dsh.profile.bundles` and can drop the bundle from the composition).
4. Test against the known regression pages: recipetineats antipasto-chickpea-salad
   (photos retained) and joshuaweissman tonkatsu (related-recipe column rejected).
5. Update `README.md` (and this file) in the same change.

## Work files layout (run-scoped staging)

Every extraction writes into its own run under `<tempDir>/runs/` (`<slug>-<YYYYMMDD-HHMMSS>`,
created without `recursive` so a same-second collision fails loudly instead of mixing files):

```
runs/<slug>-<ts>/
├── page.dump                  # RedNote page
├── <host-slug>.md             # web text
├── <track>.subtitles.txt      # video flows
├── media/                     # the source's own files: video.mp4, cover.jpg, audio.wav
├── video-frames/              # frames sampled from the video (photo + OCR inputs)
├── ocr-sheets/                # 4×4 contact sheets for OCR judging (disposable)
└── photos/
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
