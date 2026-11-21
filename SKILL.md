# Recipe extraction → Paprika YAML

Extract a recipe from one of the supported sources, reconcile all evidence with the main agent, and save a Paprika-importable `.yaml` file.

## Sources and routing

### 1. Xiaohongshu (RedNote) link

Use the Apify MCP tools (`mcp__rednote__*`).

1. **Run the scraper** with the tool whose name contains `rednote-note-detail-scraper` (or use `mcp__rednote__call-actor`). Input:
   - `noteUrls: [<the share link or note URL>]` (required)
   - `downloadSubtitles: true` — get the SRT subtitles when they exist
   - `downloadVideos: true` — need the video file when the description is insufficient
   - `videoQuality: "highest"` (if the field exists)
   - `downloadImages: false`, `downloadCovers: false` — not needed for recipe extraction
   - If the call returns while the run is still `RUNNING`, poll `mcp__rednote__get-actor-run` (with the run id) until it is `SUCCEEDED`, then read results with `mcp__rednote__get-dataset-items` (using the `datasetId` from the run).
2. **Collect evidence** from the dataset item(s): `title`, `desc` (description), the SRT subtitles (a text field or a file URL), and the video download URL (fields such as `videoDownloadUrl`, `videoUrl`, `video`). If the SRT arrives as a URL, download it with `recipe_download_media` (auth `auto`).
3. **Decide the pipeline** (your judgment, in this order):
   - If the description contains **both** a complete ingredient list (quantities included) **and** detailed cooking steps → **skip ASR and OCR**. Use the description plus the SRT (if available) as the evidence. Do not download the video.
   - Otherwise (missing or partial ingredients/steps in the description) → run the media pipeline:
     1. `recipe_download_media` with the video URL (auth `auto`).
     2. `recipe_probe_media` on the downloaded file to learn its duration and whether it has audio.
     3. In parallel:
        - **ASR subagent** — spawn a subagent that calls `recipe_extract_audio` then `recipe_asr_transcribe` (language hint `zh` for RedNote audio). **Skip the ASR entirely when a usable SRT is present** (use the SRT instead).
        - **OCR subagent** — spawn a subagent that calls `recipe_extract_frames` then `recipe_ocr_frames` (hint: burned-in subtitles and on-screen recipe text).
        - Give each subagent a short prompt: which tool calls to make, and to return only a compact structured summary of the extracted text (transcribe verbatim — never infer or invent missing content).
4. **Never translate.** RedNote content stays in Chinese.

### 2. Recipe web page (non-RedNote)

- Fetch the page with the built-in `web_fetch` tool. Extract title, ingredients, steps, notes, servings and times from the page text.
- No media processing. Languages supported: Chinese, English, French, and other common languages — always keep the source language.

### 3. Pasted text / local file

- Pasted text: use it directly.
- Local file: read it with the `read` tool.
- Same rule: keep the source language.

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
- **Ingredients** — one per line, `quantity unit ingredient`, original units preserved (g, ml, 勺…). Merge duplicate entries; keep ambiguity notes when channels disagree. When the recipe has natural sections (dressing, marinade, garnish…), group them under header lines that end with `:` (e.g. `酱汁:`), with the following lines belonging to that section; add sensible groupings even when the source has none, but only when they genuinely help. Keep headers short and flat (no nesting).
- **Steps** — one action per line, written as plain sentences WITHOUT numbers (the YAML tool renumbers them `1. 2. 3.` and restarts the numbering at 1 in each section). Prefer the most detailed channel; fill gaps from the others.
- **Step sections** — organize the steps into sections when the recipe has natural phases (marinade, sauce, assembly…). Analyze whatever sections the source provides: keep the ones that make sense, and merge, split, rename, or drop the ones that don't; add sections when they genuinely help, but only then. Write each section header on its own line as `# Header name` — no number, no colon, single level only. A blank line separates sections, but there is no blank line before a header that is the very first line of the directions.
- **Notes** — one note per line, without bullets or numbers (the tool turns multiple notes into a numbered list and leaves a single note plain). Tips, substitutes, storage advice from the description, SRT, or OCR text.
- **Servings, prep/cook time** — infer from text when stated. Never set difficulty, rating, nutritionalInfo, or categories, and do not move that data into other fields (title, notes): the YAML tool deliberately omits these four.
- **source / source_url** — the note or page URL, and `source: 小红书` (or the site name) for Xiaohongshu.
- Resolve inconsistencies: when ASR/OCR/SRT disagree on a quantity, pick the most reliable channel and mention the alternative in notes.
- Do not translate, and do not convert units. Use ASCII digits and consistent spacing.

## Temperature normalization

Apply to every temperature mentioned in the directions and notes:

- **Dual units, always.** Write every numeric temperature as `°F/°C` with both values, converting the missing unit and replacing the original mention inline: `425°F` → `425°F/220°C`, `350°F` → `350°F/175°C`. Convert with F = C × 9/5 + 32 and C = (F − 32) × 5/9, then round both values to the nearest 5. This covers oven, stovetop, oil, water, and resting temperatures — any temperature in the text.
- **Fan-forced / convection (oven temperatures only).** When the recipe mentions a fan-forced (convection) temperature, or gives an instruction such as "reduce by 20 degrees for fan-forced", append the fan value in parentheses, also in both units: `425°F/220°C (390°F/200°C fan-forced)`. Compute the reduction in the unit the recipe states (a °C recipe reduces by °C, a °F recipe by °F), then convert and round the result. If the recipe says nothing about fan/convection, add no fan value.
- **Label in the recipe's language.** Use the term natural to the recipe's dialect: Australian English "fan-forced", US English "convection", French "chaleur tournante", Chinese "热风循环", and so on.
- **Gas marks** are left exactly as written — do not convert them.
- Never invent temperatures, and never apply conversions to non-temperature numbers (quantities, timers).

## Save the YAML

Call `recipe_write_paprika_yaml` with `recipeJson` being a JSON string of the canonical recipe:

```json
{
  "name": "…", "ingredients": ["…", "…"], "directions": ["…", "…"],
  "servings": "…", "source": "…", "sourceUrl": "…", "prepTime": "…", "cookTime": "…",
  "notes": "…"
}
```

The tool enforces the standard format and writes `<workspace>/recipes/<name>.yaml`: fixed field order, steps renumbered `1. 2. 3.` restarting at 1 in each section, step sections headed by `# Header` lines separated by a blank line, ingredient headers ending in `:` with a blank line before each section, notes as a numbered list (plain when single), and no difficulty, rating, nutritional_info, or categories fields. It never overwrites — a repeat save gets a `-2` suffix — and it returns the canonicalized recipe it wrote. Report the saved path and show a short recipe summary in chat. The user imports it in Paprika via **File → Import…**.

## Failure handling

- Apify MCP tools missing or erroring → report that the `rednote` MCP connection needs `RECIPE_EXTRACTOR_APIFY_TOKEN` in the DSH credential store, or that the note could not be scraped.
- ASR/OCR tools report which credential (`RECIPE_EXTRACTOR_OPENROUTER_API_KEY`) or model is missing — relay that, do not guess.
- Video longer than the configured audio cap → tell the user; do not raise limits silently.

## Cost and scope guardrails

- ASR only when SRT is absent AND the description is insufficient.
- OCR only when the description is insufficient.
- Frame and audio caps come from the plugin configuration; respect them.
