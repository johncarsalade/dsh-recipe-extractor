# Recipe extractor

A native DeepSeek Harness plugin that extracts recipes from Xiaohongshu (RedNote) links, recipe web pages, and pasted text, and saves a YAML file you can import into [Paprika Recipe Manager](https://www.paprikaapp.com/help/v4/mac/settings/#importrecipes) (File → Import…).

## How it works

1. **Xiaohongshu link** — the plugin's `rednote` MCP connection runs the [RedNote note detail scraper](https://apify.com/zen-studio/rednote-note-detail-scraper) on Apify and reads the note title, description, SRT subtitles, and video.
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
```

Create a dedicated Apify token (you can scope it to the RedNote scraper actor) and a dedicated OpenRouter key with a spend limit. The store hot-reloads; changes take effect on the next request.

## Requirements

- ffmpeg on the PATH (`brew install ffmpeg`), used for audio and frame extraction.
- An Apify account with usage credit (the scraper actor is usage-priced).
- An OpenRouter account with credit (ASR is billed per audio second; OCR per token).

## Tools

| Tool | Purpose |
| --- | --- |
| `recipe_download_media` | Download video/subtitle files (attaches the Apify token for `*.apify.com` hosts). |
| `recipe_probe_media` | ffprobe summary: duration, streams, codecs, dimensions. |
| `recipe_extract_audio` | 16 kHz mono WAV extraction for ASR. |
| `recipe_extract_frames` | Frame sampling + 4×4 contact sheets for OCR judging. |
| `recipe_asr_transcribe` | OpenRouter speech-to-text (`qwen/qwen3-asr-1.7b`). |
| `recipe_ocr_frames` | OpenRouter vision OCR (`perceptron/perceptron-mk1`): judge frames, then transcribe. |
| `recipe_write_paprika_yaml` | Validate, normalize to the standard format, and save the Paprika YAML file. |

## Standard recipe format

`recipe_write_paprika_yaml` normalizes every recipe to one consistent shape:

- Fixed field order: `name → servings → source → source_url → prep_time → cook_time → notes → ingredients → directions`.
- Steps are stripped of any existing numbering and renumbered `1. 2. 3.`, restarting at 1 in each section; sections are headed by `# Header` lines separated by a blank line (no blank line before a header that starts the directions).
- Ingredient group headers must end with `:` (no space before or after it) and each section is separated by a blank line.
- Notes become a numbered list when there are several; a single note stays plain.
- Full-width digits are converted to ASCII and whitespace is collapsed; units are never converted and text is never translated.
- Temperatures in directions and notes are always written in both `°F` and `°C` (converted and rounded to the nearest 5), with the fan-forced/convection equivalent appended in parentheses when the recipe mentions one; gas marks are left as written.
- Non-English recipe names are written `Original (English)`: the English name comes from the source when provided, else from a web search for the established dish name; when no credible candidate exists the original name stays alone.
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
    openrouterBaseUrl: https://openrouter.ai/api/v1
    tempDir: .recipe-extractor   # media work files, relative to the session workspace
    outputDir: recipes           # YAML output, relative to the session workspace
    frameIntervalSec: 3
    maxFrames: 60
    maxSheets: 3
    maxOcrFrames: 12
    maxAudioSeconds: 600         # cost guardrail for ASR
    ffmpegPath: ffmpeg
    ffprobePath: ffprobe
    frameScale: 1280             # full-res frame width for stage-2 OCR
    sheetScale: 480              # contact-sheet cell width for stage-1 judging
```

## Troubleshooting

- **`rednote` MCP tools missing / waiting for credentials** — check `RECIPE_EXTRACTOR_APIFY_TOKEN` in the credential store; the MCP row resolves it at connection time.
- **ASR/OCR reports a missing key** — check `RECIPE_EXTRACTOR_OPENROUTER_API_KEY`.
- **Paprika import fails** — the YAML must stay UTF-8 with the `ingredients:`/`directions:` block scalars; validate with an online YAML validator.
