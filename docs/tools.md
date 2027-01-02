# Tool reference

The complete inventory of the plugin's tools, in pipeline order. One recipe extraction is
driven by the `recipe-extractor` skill; every tool call and its result shape is documented
below. This file is the canonical reference — the README summarizes, this file details.

- `recipe_rednote_info` — the local RedNote scraper: resolves the share link → canonical
  xiaohongshu.com URL with `xsec_token` → `--dump-single-json` (title/desc/full-res cover
  from `thumbnails[0]`/video formats, direct stream preferred) → `--write-pages` for the
  subtitle tracks (`source` → `zh-CN`); the page is saved as `page.dump` in a fresh run
  directory; returns `{title, description, coverImageUrl, videoUrl, author,
  videoWidth/Height/DurationSec, subtitleTrack, subtitleUrl, runDir}`, where `author` is
  the note's nickname, falling back to `RedNote`.
- `recipe_youtube_info` — yt-dlp `--dump-single-json`: title, full description (inline,
  uncapped), thumbnail, videoId, duration, `language`, and `author` (the
  channel, falling back to the uploader, falling back to `YouTube`); subtitle selection
  inside the tool (manual tracks first, then auto tracks matching the `language` field),
  returned as `subtitleTrack` (label) + `subtitleTrackUrl`.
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
  `<runDir>/media`; required `purpose` chooses the home: `'ocr'` writes
  `<runDir>/ocr/video-frames` + `<runDir>/ocr/sheets`, `'photo'` writes
  `<runDir>/photos/video-frames` with no sheets (both accept `workDir`, default a fresh
  run directory).
- `recipe_asr_transcribe` — OpenRouter `qwen/qwen3-asr-1.7b` via `/audio/transcriptions`
  (base64 `input_audio`, format `wav`). WAVs over ~24 MB are ffmpeg-split into ~9-minute
  segments, transcribed sequentially, and concatenated (no duration cap).
- `recipe_ocr_frames` — OpenRouter `perceptron/perceptron-mk1`: judge ALL contact sheets,
  then transcribe every selected frame (no caps); duplicate transcriptions are dropped by
  normalized text. Takes the `framesDir` (run dir) containing the `ocr/` subdirectory
  (`video-frames/` + `sheets/`).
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
- `recipe_write_paprika_yaml` — canonical YAML writer: fixed field order
  `name → servings → source → source_url → prep_time → cook_time → photo → notes →
  ingredients → directions`; steps renumbered restarting per `# Header` section;
  ingredient headers end with `:`; notes numbered when multiple; difficulty/rating/
  nutritional_info/categories never written; an existing filename asks the user (via
  the approval service) for permission to replace, and fails without writing when the
  approval is denied or unavailable.
