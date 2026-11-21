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
        - Give each subagent a short prompt: which tool calls to make, and to return only a compact structured summary of the extracted text (not full logs).
4. **Never translate.** RedNote content stays in Chinese.

### 2. Recipe web page (non-RedNote)

- Fetch the page with the built-in `web_fetch` tool. Extract title, ingredients, steps, notes, servings, times, categories from the page text.
- No media processing. Languages supported: Chinese, English, French, and other common languages — always keep the source language.

### 3. Pasted text / local file

- Pasted text: use it directly.
- Local file: read it with the `read` tool.
- Same rule: keep the source language.

## Reconciliation (you, the main agent)

Merge every evidence channel into ONE canonical recipe:

- **Title** — from the post/page title; keep the original language.
- **Ingredients** — one per line, `quantity unit ingredient`, original units preserved (g, ml, 勺…). Merge duplicate entries; keep ambiguity notes when channels disagree. When the recipe has natural sections (dressing, marinade, garnish…), group them under header lines that end with `:` (e.g. `酱汁:`), with the following lines belonging to that section; add sensible groupings even when the source has none, but only when they genuinely help. Keep headers short and flat (no nesting).
- **Steps** — one action per line, written as plain sentences WITHOUT numbers (the YAML tool renumbers them `1. 2. 3.`). Prefer the most detailed channel; fill gaps from the others.
- **Notes** — one note per line, without bullets or numbers (the tool turns multiple notes into a numbered list and leaves a single note plain). Tips, substitutes, storage advice from the description, SRT, or OCR text.
- **Servings, prep/cook time, categories** — infer from text when stated; categories 2–4 in the source language. Never set difficulty, rating, or nutritionalInfo, and do not move that data into other fields (title, notes, categories): the YAML tool deliberately omits these three.
- **source / source_url** — the note or page URL, and `source: 小红书` (or the site name) for Xiaohongshu.
- Resolve inconsistencies: when ASR/OCR/SRT disagree on a quantity, pick the most reliable channel and mention the alternative in notes. Never invent quantities.
- Do not translate, and do not convert units. Use ASCII digits and consistent spacing.

## Save the YAML

Call `recipe_write_paprika_yaml` with `recipeJson` being a JSON string of the canonical recipe:

```json
{
  "name": "…", "ingredients": ["…", "…"], "directions": ["…", "…"],
  "servings": "…", "source": "…", "sourceUrl": "…", "prepTime": "…", "cookTime": "…",
  "categories": ["…"], "notes": "…"
}
```

The tool enforces the standard format and writes `<workspace>/recipes/<name>.yaml`: fixed field order, steps renumbered `1. 2. 3.`, ingredient headers ending in `:` with a blank line before each section, notes as a numbered list (plain when single), categories deduped and capped, and no difficulty, rating, or nutritional_info fields. It never overwrites — a repeat save gets a `-2` suffix — and it returns the canonicalized recipe it wrote. Report the saved path and show a short recipe summary in chat. The user imports it in Paprika via **File → Import…**.

## Failure handling

- Apify MCP tools missing or erroring → report that the `rednote` MCP connection needs `RECIPE_EXTRACTOR_APIFY_TOKEN` in the DSH credential store, or that the note could not be scraped.
- ASR/OCR tools report which credential (`RECIPE_EXTRACTOR_OPENROUTER_API_KEY`) or model is missing — relay that, do not guess.
- Video longer than the configured audio cap → tell the user; do not raise limits silently.

## Cost and scope guardrails

- ASR only when SRT is absent AND the description is insufficient.
- OCR only when the description is insufficient.
- Frame and audio caps come from the plugin configuration; respect them.
