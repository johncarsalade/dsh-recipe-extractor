# Recipe extraction → Paprika YAML

Extract a recipe from one of the supported sources, reconcile all evidence with the main agent, and save a Paprika-importable `.yaml` file.

## Sources and routing

### 1. Video sources (Xiaohongshu RedNote + YouTube)

Both video sources share ONE workflow: scrape → normalize to a common evidence shape → shared decision ladder, media pipeline, and photo pipeline. Only the scrape step differs per source; when changing the workflow, edit the shared part so both sources stay in sync.

#### 1a. RedNote (Xiaohongshu) link — scrape (local yt-dlp, no Apify)

1. **Call `recipe_rednote_info(shareLink)`** with the `xhslink.cn` / `xhslink.com` share link (share links only). The tool resolves the link, fetches the note with yt-dlp, and returns the common evidence:
   - `title` → title
   - `description` → description
   - `coverImageUrl` → the full-resolution cover (from the note's image list)
   - `videoUrl` → the original video stream URL (pre-transcode when available, HD transcode otherwise)
   - `subtitleUrl` → the chosen subtitle track, with the selection applied inside the tool: the note's own `source` track first, else the `zh-CN` track; use NO other track.
2. **Map to the common evidence shape**:
   - `subtitleUrl` → `subtitleText`: call `recipe_subtitle_to_text(url, workDir: runDir)` — `runDir` comes from `recipe_rednote_info` — and read the saved `.txt` file; when `subtitleUrl` is empty, `subtitleText` stays empty (the ASR ladder then covers the audio).

#### 1b. YouTube video / Short — scrape (yt-dlp, no Apify)

1. **Get the metadata** with `recipe_youtube_info(url)` (local yt-dlp, free). The tool returns `title`, the full `description` (inline, uncapped), `thumbnailUrl`, `videoId`, `durationSec`, `language` (the video's stated language), and the chosen subtitle track as `subtitleTrack` (label) + `subtitleTrackUrl` — the selection is applied inside the tool: the creator's own (manual) subtitles first; if none, the auto-generated track in the video's language; otherwise both are empty.
2. **Map to the common evidence shape**:
   - `title` → title
   - `description` → description
   - `thumbnailUrl` → `coverImageUrl`
   - `subtitleTrackUrl` → `subtitleText`: call `recipe_subtitle_to_text(url, workDir: runDir)` — `runDir` comes from `recipe_youtube_download` — and read its saved `.txt` file; when `subtitleTrackUrl` is empty, `subtitleText` stays empty.
   - `videoId` → `videoId` (pass it to `recipe_youtube_download`)
   - `language` → the ASR language hint
   - the video URL → `videoUrl`

#### 1c. Shared video workflow (both sources)

Once the evidence is normalized (`title, description, subtitleText, videoUrl, coverImageUrl`), RedNote and YouTube behave identically:

1. **Run the media pipeline** (always, for every video):
   1. Download the video into the run: RedNote → `recipe_download_media(videoUrl, workDir: runDir)`; YouTube → `recipe_youtube_download(url, videoId, workDir: runDir)` (local yt-dlp, ≤1080p short side, free). The download returns its `runDir`; thread it as `workDir` into every later tool call so one recipe stays in one `runs/<slug>-<ts>/` directory.
   2. `recipe_probe_media` on the downloaded file to learn its duration and whether it has audio.
   3. In parallel:
      - **ASR subagent** — spawn a subagent that calls `recipe_extract_audio` then `recipe_asr_transcribe` (language hint: `zh` for RedNote; the `language` field from `recipe_youtube_info` for YouTube). **Skip the ASR entirely when `subtitleText` is present** (use it instead). Long audio is chunked automatically by the tool.
      - **OCR subagent** — **only when the description does NOT contain a complete ingredient list (with quantities)**: spawn a subagent that calls `recipe_extract_frames` with `minIntervalSec: 1`, `maxFrames: 360`, `purpose: 'ocr'`, `workDir: runDir` (frames → `ocr/video-frames/` + `ocr/sheets/`) then `recipe_ocr_frames` with the returned `runDir` (hint: burned-in subtitles and on-screen recipe text). When the description's ingredient list is complete, skip OCR — the frames in the photo step cover the visual evidence.
      - Give each subagent a short prompt: which tool calls to make, and to return only a compact structured summary of the extracted text (transcribe verbatim — never infer or invent missing content).
2. **Never translate.** Video content stays in the source language (Chinese for RedNote; the video's own language for YouTube).

### 2. Recipe web page (non-RedNote)

- Fetch the page text with `recipe_fetch_web_text` (Apify web-fetch — paid per fetched page, intended usage). It saves clean markdown into a run directory (`runs/<host>-<ts>/<host>.md`) and returns the file path, a short preview, and `runDir` — thread `runDir` as `workDir` into the later photo calls.
- Read the saved markdown file with the `read` tool (use `offset`/`limit` for long pages) and extract title, ingredients, steps, notes, servings and times from its text.
- **Dual units (web only)**: the ingredient lines you extracted from the fetched text are the BASE — the fetched text is always the primary source and the browser never replaces it. Count only lines that carry a metric or imperial unit (g, ml, l, kg, cups, tbsp, tsp, oz, lb…); unit-less lines ("a pinch", "1 clove garlic") do not count. If EVERY counted line already shows both units — or no line carries units — skip this step. Otherwise call `recipe_browser_dual_units(url)` IN PARALLEL with `recipe_collect_web_photos(url, workDir: runDir)`.
  - `found: true` → the tool returns ingredient ROWS (`{name, qtyDefault, qtyToggled}`; section headers are skipped). Pair each base line to its row by NAME, greedily in display order (the BASE's own section headers anchor the pairing; order disambiguates duplicates such as two "milk" lines). The row's `qtyToggled` is the site's alternate-system value for that line; the base value stays primary. Captured rows whose names never match a base line are DISCARDED — they cannot enter the recipe. **Wholesale gate**: if not nearly every base line finds a matching row, discard ALL alternates and ship single-system (the capture is not trustworthy).
  - Base is metric: the paired alternate (site's imperial) is kept in parentheses after the metric values (the fill step then produces the final canonical line). Gate failure or `found: false` → metric-only lines.
  - Base is imperial (US-style): the paired alternate is the site's own metric value and becomes the primary metric value for that line; unpaired lines (or gate failure) stay imperial and get their metric from `recipe_canonicalize_ingredients` in the next step instead.
  - `found: false` → keep the single-system ingredients; mention the skip reason (`missing-key`, `no-toggle`, `timeout`, `validation-failed`, …) in the final summary. Never convert units yourself — only the site's own numbers are used.
- **Canonical lines**: after the dual-units step, run `recipe_canonicalize_ingredients` on the ingredient lines — see the shared canonicalize rule under Reconciliation.
- **Fail fast**: if `recipe_fetch_web_text` throws (Apify error, quota, timeouts), report the error to the user — do NOT improvise alternative fetch methods (no AMP guesses, no other Apify actors, no silent retries).
- No media processing. Languages supported: Chinese, English, French, and other common languages — always keep the source language.

### 3. Pasted text / local file

- Pasted text: use it directly.
- Local file: read it with the `read` tool.
- Same rule: keep the source language. Run `recipe_canonicalize_ingredients` on the ingredient lines — see the shared canonicalize rule under Reconciliation.

## Reconciliation (you, the main agent)

Merge every evidence channel into ONE canonical recipe.

**Ground-truth rule — never invent.** Everything written into the recipe must come from the collected evidence (title, description, SRT, ASR transcript, OCR text, page text). No guessed ingredients, quantities, steps, techniques, temperatures, times, servings, or notes; no "standard" additions; no plausible fill-ins:

- A value that is missing stays missing — omit the field rather than estimating it.
- Reorganizing and rewording are allowed (numbering, sections, headers, grouping, deduplication, formatting, and rephrasing sentences for clarity — e.g. turning rambling video speech into a clean step) — but adding or changing factual content is not. The facts — ingredients, quantities, techniques, temperatures, times — must remain exactly what the source says. Section and group headers may be added, merged, split, or renamed, but they must describe what the source says, not add facts.
- The only transformations permitted are formatting and unit display: ASCII digits, spacing, and the °F/°C dual display with fan-forced conversions described below.
- When sources conflict, choose the most reliable channel and mention the alternative in notes — never synthesize a third value.

- **Title** — from the post/page title. For non-English names, format it as `Original name (English name)`:
  - First look in the evidence for a provided English title (bilingual title cards, English captions, the page's own English title). If it is a clean dish name, use it verbatim — **no web search**.
  - Only when no English title is provided, or the provided one is a full sentence or clunky phrase, use `web_search` to find the most likely established English name of the dish, preferring the commonly used name over a word-for-word translation.
  - If no credible candidate turns up, keep the original name alone — never invent an English name.
  - English names stay unchanged.
- **Ingredients** — one per line. **Canonicalize rule (every recipe, every source)**: after reconciliation, run `recipe_canonicalize_ingredients` on the final ingredient lines — RedNote, web, pasted text, and YouTube alike. The tool returns each line as a canonical, metric-first, typography-normalized `merged` line — **use the `merged` text verbatim for every line** (even untouched ones; the tool applies typography to those too). Solids become `X g` (originals verbatim in parentheses when non-metric); liquids become `X g / Y ml`; when a liquid line has no cup/Tbsp/tsp, the tool adds a computed Canadian reference in parentheses (250-ml cup, US Tbsp/tsp, mixes allowed), e.g. `254 g / 250 ml (1 cup) milk` or `227 g / 231 ml (¾ cup + 3 Tbsp) heavy cream`. Originals are never converted or re-quantized — a US `1 cup` stays `1 cup` even though computed references use the 250-ml cup. Metric lines and Chinese text pass through with light typography only. After the tool: apply name casing (lowercase except proper nouns), split combined lines so each quantity gets its own line, and leave `about …` qualifiers and can/jar counts as written. Merge duplicate entries; keep ambiguity notes when channels disagree. When the recipe has natural sections (dressing, marinade, garnish…), group them under header lines that end with `:` (e.g. `酱汁:`), with the following lines belonging to that section; add sensible groupings even when the source has none, but only when they genuinely help. Keep headers short and flat (no nesting).
- **Steps** — one action per line, written as plain sentences WITHOUT numbers (the YAML tool renumbers them `1. 2. 3.` and restarts the numbering at 1 in each section). Prefer the most detailed channel; fill gaps from the others.
- **Step sections** — organize the steps into sections when the recipe has natural phases (marinade, sauce, assembly…). Analyze whatever sections the source provides: keep the ones that make sense, and merge, split, rename, or drop the ones that don't; add sections when they genuinely help, but only then. Write each section header on its own line as `# Header name` — no number, no colon, single level only. A blank line separates sections, but there is no blank line before a header that is the very first line of the directions.
- **Notes** — one note per line, without bullets or numbers (the tool turns multiple notes into a numbered list and leaves a single note plain). Tips, substitutes, storage advice from the description, SRT, or OCR text.
- **Servings, prep/cook time** — infer from text when stated. Never set difficulty, rating, nutritionalInfo, or categories, and do not move that data into other fields (title, notes): the YAML tool deliberately omits these four.
- **source / source_url** — `source` is the tool-provided `author` value, used verbatim: the RedNote nickname (or `RedNote`), the YouTube channel (or `YouTube`), or the site name for web pages. `source_url` is the note, video, or page URL.
- Resolve inconsistencies: when ASR/OCR/SRT disagree on a quantity, pick the most reliable channel and mention the alternative in notes.
- Do not translate, and do not convert units. Use ASCII digits and consistent spacing.

## Casing

Apply when writing the title and the section/group headers, always in the recipe's language, with the convention native to that language:

- **Title (name) → title case:**
  - English: capitalize all major words; lowercase articles, conjunctions, and short prepositions (a, an, the, and, but, or, for, nor, on, at, to, by, with, of) unless first or last: `jalapeno sauce` → `Jalapeño Sauce`, `beef pepper rice` → `Beef Pepper Rice`.
  - French / Spanish / Italian / Portuguese: capitalize the first word and proper nouns only — no English-style major-word casing: `crêpes bretonnes` → `Crêpes bretonnes`.
  - German: capitalize the first word and every noun, per German orthography: `wiener schnitzel` → `Wiener Schnitzel`.
  - Chinese / Japanese / Korean: no case changes.
  - Dual-language titles (`Original (English)`): case each side by its own language's convention; the English side always uses English title case: `Crêpes bretonnes (Breton Crêpes)`, `复刻胡椒厨房牛肉饭 (Beef Pepper Rice)`.
- **Headers → sentence case** — ingredient group headers (ending with `:`) and directions section headers (`# …`): capitalize the first word only; keep proper nouns and note labels capitalized: `PASTA:` → `Pasta:`, `BÉCHAMEL:` → `Béchamel:`, `COOK THE RAGU` → `Cook the ragu`, `CHOOSE ONE JALAPEÑO (NOTE 1):` → `Choose one jalapeño (Note 1):`. In German headers, nouns stay capitalized per German orthography. CJK headers are unchanged.

## Temperature normalization

Apply to every temperature mentioned in the directions and notes:

- **Dual units, always.** Write every numeric temperature as `°F/°C` with both values, converting the missing unit and replacing the original mention inline: `425°F` → `425°F/220°C`, `350°F` → `350°F/175°C`. Convert with F = C × 9/5 + 32 and C = (F − 32) × 5/9, then round both values to the nearest 5. This covers oven, stovetop, oil, water, and resting temperatures — any temperature in the text.
- **Fan-forced / convection (oven temperatures only).** When the recipe mentions a fan-forced (convection) temperature, or gives an instruction such as "reduce by 20 degrees for fan-forced", append the fan value in parentheses, also in both units: `425°F/220°C (390°F/200°C fan-forced)`. Compute the reduction in the unit the recipe states (a °C recipe reduces by °C, a °F recipe by °F), then convert and round the result. If the recipe says nothing about fan/convection, add no fan value.
- **Label in the recipe's language.** Use the term natural to the recipe's dialect: Australian English "fan-forced", US English "convection", French "chaleur tournante", Chinese "热风循环", and so on.
- **Gas marks** are left exactly as written — do not convert them.
- Never invent temperatures, and never apply conversions to non-temperature numbers (quantities, timers).

## Photo selection

After reconciliation and BEFORE saving the YAML, offer the user a photo (the photo is optional):

- **Text source** — skip entirely: no search, no question.
- **Video sources (RedNote + YouTube)** — candidates are the cover image (RedNote: `coverImageUrl` from `recipe_rednote_info`; YouTube: `thumbnailUrl`) plus the best frames of the downloaded video: run `recipe_extract_frames` with `minIntervalSec: 1`, `maxFrames: 120`, `headSec: 180`, `tailSec: 300`, `purpose: 'photo'`, `workDir: runDir` (the finished dish usually appears at the start or the end), then include ALL of the extracted frames as candidates (no sampling — the prepare tool's vision model ranks every frame in chunked rounds; it is cheap).
- **Web recipe** — call `recipe_collect_web_photos(url, workDir: runDir)` to harvest the page's dish photos into the run's `photos/collected/` (each candidate carries a structural digest: alt text, headings, link targets, container classes, position; the digests are also persisted as `digests.json`).
- **Prepare** — pass candidate paths (or a directory, which expands to its contained images in filename order) and digests (same order) to `recipe_prepare_photo_candidates`; **for video sources pass `images: [coverPath, framesDir]`** with `protectedIndices: [1]` (the cover/thumbnail is position 1 in the expanded list) so the thumbnail is never rejected, survives dedup, and always leads the card. Pass `workDir: runDir` (or omit it — the tool derives the run from the first image path); outputs land in `photos/candidates/` with intermediates in `photos/previews/`. Serving shots are DISCOVERED, not assumed: every ranking chunk also returns its best sliced/plated shot, those candidates are advanced through the rounds and shown to the Finalize call, which must keep one; when the model drops them all, the tool inserts the best-ranked discovered serving shot right after the thumbnail. No position parameters needed. Pass a hint = the dish name **plus a short description of the dish** (its main components and appearance, drawn from the reconciled recipe — e.g. "a hazelnut mousse log with a clementine insert and a Dulcey crisp layer"); this helps the vision model recognize preparation and plating shots of THIS dish in video frames. The vision model rejects images that do not show this recipe at all (other dishes, people, logos, screenshots) and blurry/mid-transition frames, then ranks the rest. A single Finalize call then assembles the card: it keeps visually distinct shots (same angle + framing = duplicate; whole-dish vs sliced/served are different scenes), drops overlay-bearing images, and gives each kept image a square crop that excludes text/watermark/drawings (largest square, optional zoom clamped 0.85–1, ≤1600 px). The protected thumbnail always leads; the best discovered serving shot is always included. The card shows only what the Finalize call keeps — up to 4 after the thumbnail, fewer when the video lacks distinct clean shots.
- **Present** — call `ask_user_choice` (provided by the `dsh-plugin-image-tools` dependency) with one question whose options are the prepared candidates as image options, in prepared order: each `{ "label": "Photo 1 (Recommended)", "image": { "path": "<absolute path>" } }`, followed by a final plain-text option `{ "label": "No photo" }`. Write the question text, the option labels, and the "No photo" label in the language you are using with the user. The Web GUI renders a photo selection card with zoomable thumbnails. A skipped answer means no photo.
- **Save** — if a photo was chosen, pass its absolute path as `photoPath` to `recipe_write_paprika_yaml`; the tool base64-encodes it into the `photo:` field. Write the YAML only after the choice.
- **Cleanup** — after saving the YAML, call `recipe_cleanup_runs` (default keeps the newest 3 runs) so scratch runs never accumulate. Recipe YAMLs and plugin state are never touched.

## Save the YAML

Call `recipe_write_paprika_yaml` with `recipeJson` being a JSON string of the canonical recipe:

```json
{
  "name": "…", "ingredients": ["…", "…"], "directions": ["…", "…"],
  "servings": "…", "source": "…", "sourceUrl": "…", "prepTime": "…", "cookTime": "…",
  "notes": "…"
}
```

The tool enforces the standard format and writes `<workspace>/recipes/<name>.yaml`: fixed field order, steps renumbered `1. 2. 3.` restarting at 1 in each section, step sections headed by `# Header` lines separated by a blank line, ingredient headers ending in `:` with a blank line before each section, notes as a numbered list (plain when single), no difficulty, rating, nutritional_info, or categories fields, and an optional `photo:` field carrying the chosen photo as base64. It never overwrites silently — when the filename already exists, the tool asks the user for approval to replace the file, and fails without writing when the approval is denied or unavailable — and it returns the canonicalized recipe it wrote. Report the saved path and show a short recipe summary in chat. The user imports it in Paprika via **File → Import…**.

## Failure handling

- `recipe_rednote_info` errors → relay the message: "share link could not be resolved" = expired/private link; "RedNote metadata failed" = the note page was blocked (retry later; rare — the tool uses the same yt-dlp path as YouTube); "yt-dlp not found" = `brew install yt-dlp`.
- `recipe_youtube_info` / `recipe_youtube_download` errors → relay the message (yt-dlp missing: `brew install yt-dlp`; YouTube bot check: retry later) — do not improvise another downloader.
- ASR/OCR tools report which credential (`RECIPE_EXTRACTOR_OPENROUTER_API_KEY`) or model is missing — relay that, do not guess.

## Cost and scope guardrails

- ASR only when `subtitleText` is absent; long audio is chunked automatically.
- OCR only when the description lacks the complete ingredient list.
- RedNote + YouTube metadata and downloads are all local via yt-dlp (free); Apify is used only by the web flow's `recipe_fetch_web_text` (paid, per page).
- Frame budgets: OCR `minIntervalSec: 1, maxFrames: 360`; photos `minIntervalSec: 1, maxFrames: 120` with `headSec: 180, tailSec: 300`.
