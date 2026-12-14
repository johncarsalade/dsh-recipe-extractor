# Recipe extractor

A native DeepSeek Harness plugin that extracts recipes from Xiaohongshu (RedNote) links, recipe web pages, and pasted text, and saves a YAML file you can import into [Paprika Recipe Manager](https://www.paprikaapp.com/help/v4/mac/settings/#importrecipes) (File → Import…).

## How it works

1. **Xiaohongshu link** — `recipe_rednote_info` resolves the share link and reads the note with local yt-dlp (free, no Apify, no cookies): title, description, full-resolution cover, original video stream, and SRT subtitles.
   - When the description already contains a complete ingredient list and detailed steps, the media pipeline is skipped (the SRT is still merged when available).
   - Otherwise the video is downloaded and processed in parallel: audio transcription with OpenRouter's `qwen/qwen3-asr-1.7b` (only when no SRT is available) and frame OCR with `perceptron/perceptron-mk1`, which first judges which frames carry recipe text and then transcribes them.
2. **Web page or pasted text** — the main agent reads the page/text directly (Chinese, English, French, and other languages; the source language is always preserved).
3. The main agent reconciles every evidence channel into one canonical recipe and saves it with `recipe_write_paprika_yaml` to `<workspace>/recipes/<name>.yaml`.

The bundled `recipe-extractor` skill drives the whole pipeline; ask the agent to "extract this recipe from <link or text> and save it for Paprika".

## Credentials

Secrets live in the DSH credential store (`~/.dsh/.credentials.yaml`), never in plugin configuration or chat:

```yaml
version: 1

refs:
  RECIPE_EXTRACTOR_APIFY_TOKEN: <Apify API token>
  RECIPE_EXTRACTOR_OPENROUTER_API_KEY: <OpenRouter API key>
  RECIPE_EXTRACTOR_BROWSER_USE_API_KEY: <Browser Use API key (X-Browser-Use-API-Key), optional> 
```

Create a dedicated Apify token (used only by the web flow's `recipe_fetch_web_text`) and a dedicated OpenRouter key with a spend limit. The Browser Use key enables the dual-units feature; without it the tool soft-skips with a `missing-key` reason. RedNote and YouTube metadata and video downloads all run locally via yt-dlp (no key needed). The store hot-reloads; changes take effect on the next request.

## Requirements

- ffmpeg on the PATH (`brew install ffmpeg`), used for audio, frame extraction, and yt-dlp merges.
- yt-dlp on the PATH (`brew install yt-dlp`) for YouTube videos and Shorts.
- An Apify account with usage credit (the scraper actor is usage-priced).
- An OpenRouter account with credit (ASR is billed per audio second; OCR per token).

## Installation

### Clean install (tested) — two bundles

The photo picker needs `dsh-plugin-image-tools` from the pinned fork. In this DSH
version a link-installed bundle's `dependencies` are NOT propagated into the profile,
so install both pieces explicitly:

1. Install this bundle: **Plugins** > **Add plugin** → this directory.
2. Install the fork from the pinned tag:
   `plugin_manager` `install_bundle` → `github:johncarsalade/dsh-plugin-image-tools#v0.7.4-ours.2`
3. Disable the fork's own row so this bundle's patch row is the single provider:
   `plugin_manager` `set_bundle` → `dsh-plugin-image-tools`, enabled `false`.
4. Set the credentials (below) and restart the client.

### Single-command install (planned, untested) — published bundle

If this bundle is published to a Git repo, a package install brings its declared
dependencies along:

`plugin_manager` `install_bundle` → `github:<you>/dsh-recipe-extractor#<tag>`

pnpm then fetches `dsh-plugin-image-tools` as a plain dependency (no bundle entry, no
disable step). Untested in this DSH version — verify before relying on it.

## Tools

| Tool | Purpose |
| --- | --- |
| `recipe_download_media` | Download video/subtitle files from a URL into the run's `media/` folder (plain fetch; `workDir` = the run directory). |
| `recipe_probe_media` | ffprobe summary: duration, streams, codecs, dimensions. |
| `recipe_extract_audio` | 16 kHz mono WAV extraction for ASR. |
| `recipe_extract_frames` | Frame sampling + 4×4 contact sheets (`video-frames/` + `ocr-sheets/` in the run directory) for OCR judging. |
| `recipe_asr_transcribe` | OpenRouter speech-to-text (`qwen/qwen3-asr-1.7b`). |
| `recipe_ocr_frames` | OpenRouter vision OCR (`perceptron/perceptron-mk1`): judge frames, then transcribe; takes the run directory containing `video-frames/` + `ocr-sheets/`. |
| `recipe_fetch_web_text` | Fetch a web page via the Apify `web-fetch` actor (paid, per fetched page, intended) and save the markdown into a run directory; returns the file path, a short preview, and `runDir`. Fails fast — no fallback. |
| `recipe_browser_dual_units` | Get both unit systems for a web recipe via Browser Use (paid, ~cents per use): finds the toggle, captures before/after ingredient lists, validates, returns `found: false` with a reason on any failure (soft-skip). Runs on a direct connection by default; a blocked attempt retries once through the residential proxy. |
| `recipe_canonicalize_ingredients` | Canonical-line producer for every recipe: metric-first lines (`X g` solids, `X g / Y ml` liquids), typography normalized, computed Canadian references for liquids (250-ml cup, US Tbsp/tsp); imperial volume/weight lines get metric from the bundled ExactCup/units data; metric and non-English lines pass through with typography only. |
| `recipe_collect_web_photos` | Harvest candidate dish-photo URLs from a recipe page (og:image, schema.org, `<img>`) with structural digests, download them into `photos/collected/`, persist `digests.json`, and dedup near-identical variants (URL canonicalization + perceptual hash). |
| `recipe_prepare_photo_candidates` | Vision-ranked photo card (qwen4, latency-routed, parallel chunks): dedup → ranking → one Finalize call that keeps distinct, overlay-free shots (thumbnail always first, serving shot discovered per chunk and enforced), largest-square crops with optional slight zoom, ≤1600 px. Accepts a frames directory in `images`; writes `photos/candidates/` (previews in `photos/previews/`) in the run directory. |
| `recipe_youtube_info` | yt-dlp metadata for a YouTube video/Short: title, full description (inline, uncapped), thumbnail, videoId, duration, the video's `language`, and the chosen subtitle track (`subtitleTrack` + `subtitleTrackUrl`). |
| `recipe_subtitle_to_text` | Shared subtitle converter for both video sources: SRT/VTT/json3 (local path or URL) → cue-line text saved to a `.txt` file; consecutive duplicate lines collapsed. |
| `recipe_youtube_download` | yt-dlp download: best ≤1080p short-side video + audio merged to mp4; `videoId` from `recipe_youtube_info` names the file; fail-fast on missing binary or bot checks. |
| `recipe_cleanup_runs` | Prune old extraction runs, keeping the newest `keep` runs (default `cleanupKeep`); never touches the `recipes/` output or plugin state. |
| `recipe_write_paprika_yaml` | Validate, normalize to the standard format, and save the Paprika YAML file (optional base64 `photo:` via `photoPath`). |

## Standard recipe format

`recipe_write_paprika_yaml` normalizes every recipe to one consistent shape:

- Fixed field order: `name → servings → source → source_url → prep_time → cook_time → notes → ingredients → directions`.
- Steps are stripped of any existing numbering and renumbered `1. 2. 3.`, restarting at 1 in each section; sections are headed by `# Header` lines separated by a blank line (no blank line before a header that starts the directions).
- Ingredient group headers must end with `:` (no space before or after it) and each section is separated by a blank line.
- Notes become a numbered list when there are several; a single note stays plain.
- Full-width digits are converted to ASCII and whitespace is collapsed; units are never converted and text is never translated.
- Temperatures in directions and notes are always written in both `°F` and `°C` (converted and rounded to the nearest 5), with the fan-forced/convection equivalent appended in parentheses when the recipe mentions one; gas marks are left as written.
- Recipe titles are written in title case per the language's native convention (English major-word casing; French/Spanish/Italian first word + proper nouns; German nouns capitalized; CJK unchanged; dual titles case each side independently with the English side in English title case), and section/group headers in sentence case with proper nouns preserved.
- Dual units for web recipes: the fetched text's ingredient lines are the base; when the page has a unit toggle and not every unit-carrying line already shows both systems, a Browser Use session (strict copyist prompt, row-based capture) supplies the toggled system, paired to the base by name with a wholesale gate — unmatched or failed captures fall back to single-system (with `recipe_canonicalize_ingredients` covering imperial lines). No unit conversion is ever done by us.
- Metric weight fill-in: lines using exclusively imperial measures get computed gram weights from the bundled [ExactCup](https://exactcup.github.io/) density tables (volume lines via density; oz/lb exactly; butter sticks 115 g). Every line is emitted metric-first and typography-normalized (space before units, short tokens, en-dash ranges, unicode fractions); liquids get a computed Canadian reference (250-ml cup + US Tbsp/tsp, mixes allowed) when the line has no cup/Tbsp/tsp. Originals stay verbatim — never converted or re-quantized.
- Non-English recipe names are written `Original (English)`: the English name comes from the source when provided, else from a web search for the established dish name; when no credible candidate exists the original name stays alone.
- Photo (optional): the user picks among at most 4 vision-ranked, content-deduped candidates (RedNote cover + video frames, or page photos for web recipes; text recipes get none). Web candidates carry structural digests so related-recipe columns, author/branding and other non-dish images are rejected before ranking. The chosen photo is square-cropped, capped at 1600×1600 JPEG, and base64-encoded into the `photo:` field.
- The photo picker uses `ask_user_choice` from [dsh-plugin-image-tools](https://github.com/johncarsalade/dsh-plugin-image-tools) (pinned `v0.7.4-ours.2`, installed in the profile from the GitHub tag; enabled by this bundle's patch row), which renders the zoomable image selection card in the Web GUI.
- Existing filenames are never overwritten: a repeat save becomes `<name>-2.yaml`, `<name>-3.yaml`, and so on.
- The tool returns the canonicalized recipe JSON it actually wrote, so what you review is what was saved.

## Configuration

Configuration lives in the profile's `cordis.patch.yml` under the `recipe-extractor` row. Defaults shown:

```yaml
- id: recipe-extractor
  name: '@local/dsh-recipe-extractor'
  config:
    asrModel: qwen/qwen3-asr-1.7b
    ocrModel: perceptron/perceptron-mk1
    photoModel: qwen/qwen4-35b-a3b  # photo ranking
    photoParallel: 8  # ranking chunks in parallel waves
    openrouterBaseUrl: https://openrouter.ai/api/v1
    ytDlpPath: yt-dlp            # YouTube metadata + downloads
    tempDir: .recipe-extractor   # work files, relative to the session workspace (see "Work files" below)
    cleanupKeep: 3               # newest extraction runs kept by recipe_cleanup_runs
    outputDir: recipes           # YAML output, relative to the session workspace
    photoMaxSize: 1600           # max photo edge in px before base64
    photoMaxCount: 5             # thumbnail + up to 4 more shots
    photoQuality: 3              # ffmpeg JPEG quality for photos (~90%)
    browserUseBaseUrl: https://api.browser-use.com
    browserUseModel: bu-4.0-mini # Browser Use agent model for dual units
    browserUseReasoning: low     # reasoning effort: low | medium | high | xhigh
    browserUseMaxWaitSec: 240    # max wait per Browser Use run (tool timeout 300s)
    browserUseEnabled: true      # set false to disable the dual-units feature
    browserUseProxyCountryCode: null # null = direct ($0.20/GB traffic); "us" = residential proxy ($5/GB)
    ffmpegPath: ffmpeg
    ffprobePath: ffprobe
    frameScale: 1280             # full-res frame width for stage-2 OCR
    sheetScale: 480              # contact-sheet cell width for stage-1 judging
```

## Work files

Every extraction writes into its own run under `.recipe-extractor/runs/<slug>-<ts>/` —
`page.dump` (RedNote), `<host>.md` (web), `<track>.subtitles.txt`, `media/` (video/cover/
audio), `video-frames/` + `ocr-sheets/`, and `photos/` (`collected/`, `candidates/`,
`previews/`). The first tool in a flow returns `runDir`; later tools take it as `workDir`.
Recipe YAMLs live in `recipes/` and plugin state in `.meta/` — both outside `runs/` and
never pruned. Old runs are cleaned up with `recipe_cleanup_runs` (keeps the newest N).

## Troubleshooting

- **`recipe_rednote_info` fails** — "share link could not be resolved" = expired/private link; "RedNote metadata failed" = the note page was blocked (rare; retry later); "yt-dlp not found" = `brew install yt-dlp`.
- **`recipe_youtube_info` / `recipe_youtube_download` fail** — yt-dlp missing (`brew install yt-dlp`) or a YouTube bot check (retry later); the error is relayed as-is.
- **`recipe_fetch_web_text` fails** — the Apify run's error is reported directly (quota, actor outage, timeouts). It is deliberate that the tool has no fallback; fix the Apify-side cause or report it.
- **`recipe_browser_dual_units` returns `found: false`** — soft-skip by design; the reason is in the tool result (`missing-key` — add `RECIPE_EXTRACTOR_BROWSER_USE_API_KEY`; `no-toggle`, `no-change`, `validation-failed`, `timeout`, `credits`, `auth`…). The recipe continues with single-system ingredients and the final summary notes it.
- **ASR/OCR reports a missing key** — check `RECIPE_EXTRACTOR_OPENROUTER_API_KEY`.
- **Paprika import fails** — the YAML must stay UTF-8 with the `ingredients:`/`directions:` block scalars; validate with an online YAML validator.
