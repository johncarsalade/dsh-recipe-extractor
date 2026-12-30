---
description: "Extracts recipes from RedNote links, YouTube videos, web pages, or pasted text into Paprika-importable YAML files."
kind: "package-bundle"
---

# Recipe Extractor

![DSH](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fjohncarsalade%2Fdsh-recipe-extractor%2Fmain%2Fpackage.json&query=%24.engines.dsh&label=DSH&color=4D6BFE&logo=deepseek&logoColor=white)

A native DeepSeek Harness plugin that extracts recipes from Xiaohongshu (RedNote) share links, YouTube videos, recipe web pages, or pasted text, and saves a YAML file you can import into [Paprika Recipe Manager](https://www.paprikaapp.com/help/v4/mac/settings/#importrecipes) (File → Import…).

## Summary

Give the agent a link or some text and it collects every piece of recipe evidence — subtitles, audio, frames, page text, photos — reconciles it into one canonical recipe, lets you pick the photo, and writes the YAML. RedNote and YouTube run fully locally with yt-dlp; web pages use the paid Apify `web-fetch` actor.

```mermaid
flowchart LR
    subgraph sources["Sources"]
        rednote["RedNote link"]
        youtube["YouTube video"]
        web["Web page"]
        text["Pasted text"]
    end
    bundle["recipe-extractor bundle (tools + skill)"]
    agent["Agent orchestration: collect evidence → reconcile"]
    card["Photo card (user picks the photo)"]
    yaml["Paprika YAML in recipes/"]
    sources --> bundle --> agent --> card --> yaml
```

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

## Use this package

### Install

1. Install this bundle: **Plugins** > **Add plugin** → this directory (or the published
   repository). The photo-picker dependency is pinned in `package.json`
   (`@johncarsalade/dsh-plugin-image-tools@0.7.6-ours.4`, fetched from npm — the exact
   version is pinned because the `-ours.N` suffix is a SemVer prerelease, which npm never
   tags `latest`), and the bundle's patch mounts its row, so one install provides both
   plugins.
2. Add the credential-store keys below and reload.

For local development, the fork's own bundle is composed as well, **before** this bundle
(distinct entry ids and the composition order keep the two same-name rows from clashing)
— see AGENTS.md.

### Requirements

- ffmpeg on the PATH (`brew install ffmpeg`) — audio, frame extraction, and yt-dlp merges.
- yt-dlp on the PATH (`brew install yt-dlp`) — RedNote and YouTube metadata and downloads.
- An Apify account with usage credit — the web-flow's page fetcher is usage-priced per page.
- An OpenRouter account with credit — ASR is billed per audio second, OCR and photo ranking per token.
- Plugin settings (models, paths, photo and Browser Use tuning): see [docs/config.md](docs/config.md).

### Credentials

Secrets live in the DSH credential store (`~/.dsh/.credentials.yaml`), never in plugin configuration or chat:

```yaml
version: 1

refs:
  RECIPE_EXTRACTOR_APIFY_TOKEN: <Apify API token>
  RECIPE_EXTRACTOR_OPENROUTER_API_KEY: <OpenRouter API key>
  RECIPE_EXTRACTOR_BROWSER_USE_API_KEY: <Browser Use API key, optional>
```

`RECIPE_EXTRACTOR_OPENROUTER_API_KEY` is required. The Apify token is needed only for web pages, and the Browser Use key only for the dual-units feature (without it the tool soft-skips). RedNote and YouTube need no key. The store hot-reloads; changes take effect on the next request.

### Extract a recipe

Ask the agent, for example *"extract this recipe from `<link or pasted text>` and save it for Paprika"*. The bundled `recipe-extractor` skill drives the flow:

- **RedNote / YouTube** — the video's own subtitles are preferred; without them the audio is transcribed (OpenRouter ASR), and when the description lacks a complete ingredient list the frames are OCR'd. The finished dish usually appears at the start or end, so frames are sampled from those windows for the photo card.
- **Web page / pasted text** — the page is fetched as clean markdown (paid Apify actor) or the text is read directly; the source language is always preserved.
- **Every source** — evidence is reconciled into one canonical recipe, you pick the photo from a vision-ranked card (or decline it), and the YAML is saved into the workspace's `recipes/` folder. Saving over an existing filename asks for your approval; a denied approval leaves the file untouched. Old extraction scratch is pruned automatically (the newest 3 runs are kept).

### What you get

The pipeline stages and the tools behind them (full reference in [docs/tools.md](docs/tools.md)):

- **Sources** — `recipe_rednote_info`, `recipe_youtube_info` (evidence: title, description, cover, subtitles).
- **Media** — `recipe_youtube_download`, `recipe_download_media`, `recipe_probe_media`, `recipe_extract_audio`, `recipe_asr_transcribe`, `recipe_extract_frames`, `recipe_ocr_frames`.
- **Web only** — `recipe_fetch_web_text`, `recipe_browser_dual_units`, `recipe_collect_web_photos`.
- **Output** — `recipe_canonicalize_ingredients`, `recipe_prepare_photo_candidates`, `recipe_write_paprika_yaml`, `recipe_cleanup_runs`.

`recipe_write_paprika_yaml` normalizes every recipe to one consistent shape:

- Fixed field order `name → servings → source → source_url → prep_time → cook_time → photo → notes → ingredients → directions`; missing values stay missing.
- Steps renumbered `1. 2. 3.` restarting per `# Header` section; ingredient group headers end with `:`; notes numbered when several, plain when single.
- Source language preserved, units never converted; temperatures always written as dual `°F/°C` rounded to the nearest 5, with the fan-forced equivalent appended when the recipe mentions one; gas marks left as written.
- Metric-first ingredient lines: imperial volume/weight lines get computed grams from the bundled density tables; liquids without cup/Tbsp/tsp get a computed Canadian reference; originals stay verbatim in parentheses.
- Non-English recipe names become `Original (English)` (source-provided name first, web search for the established dish name otherwise, never invented).
- The chosen photo is square-cropped, capped at 1600×1600 JPEG, and base64-encoded into the `photo:` field.
- An existing filename asks for approval before being replaced.

Each extraction writes its own run under `.recipe-extractor/runs/<slug>-<ts>/` (`page.dump`, `<host>.md`, subtitles, `media/`, `ocr/` with `video-frames/` + `sheets/`, and `photos/` with `video-frames/` + `collected/` + `candidates/` + `previews/`). Recipe YAMLs and plugin state live outside `runs/` and are never pruned.

Configuration lives in the profile's `cordis.patch.yml` under the `recipe-extractor` row; the defaults are documented in [AGENTS.md](AGENTS.md#config-defaults-plugin-row-config).

### Troubleshooting

- **`recipe_rednote_info` fails** — "share link could not be resolved" = expired/private link; "RedNote metadata failed" = the note page was blocked (rare; retry later); "yt-dlp not found" = `brew install yt-dlp`.
- **YouTube tools fail** — yt-dlp missing or a YouTube bot check (retry later); the error is relayed as-is.
- **`recipe_fetch_web_text` fails** — the Apify run's error is reported directly (quota, actor outage, timeouts); the tool deliberately has no fallback.
- **`recipe_browser_dual_units` returns `found: false`** — soft-skip by design; the reason is in the tool result (`missing-key`, `no-toggle`, `validation-failed`, `timeout`, …). The recipe continues single-system.
- **ASR/OCR reports a missing key** — check `RECIPE_EXTRACTOR_OPENROUTER_API_KEY`.
- **Paprika import fails** — the YAML must stay UTF-8 with the `ingredients:`/`directions:` block scalars; validate with an online YAML validator.

## Understand the implementation

<details>
<summary>Maintainer details — click to expand</summary>

The bundle's patch inserts two rows: the subpath plugin `@johncarsalade/dsh-recipe-extractor/extractor`, which registers the `recipe_*` tools and the `recipe-extractor` skill, and `image-tools`, mounted from the pinned npm dependency so the photo picker (`ask_user_choice`) ships with this bundle.

Video pipeline (RedNote + YouTube):

```mermaid
flowchart TD
    A["recipe_rednote_info / recipe_youtube_info"] --> B{"subtitle track?"}
    B -- yes --> S["recipe_subtitle_to_text"]
    B -- no --> ASR["extract_audio → asr_transcribe"]
    A --> D["download video → runDir/media"]
    D --> F["extract_frames → ocr/video-frames + ocr/sheets"]
    F --> OCR{"description has ingredients?"}
    OCR -- no --> OC["recipe_ocr_frames"]
    S --> AGENT["reconcile evidence"]
    ASR --> AGENT
    OC --> AGENT
    F --> PHOTO["prepare_photo_candidates → photos/candidates/"]
    AGENT --> PHOTO
    PHOTO --> CARD["ask_user_choice photo card"]
    CARD --> YAML["write_paprika_yaml (approval on overwrite)"]
    YAML --> CLEAN["recipe_cleanup_runs"]
```

Web pipeline:

```mermaid
flowchart TD
    A["fetch_web_text → runDir/<host>.md"] --> DUAL{"unit toggle?"}
    DUAL -- yes --> BU["browser_dual_units"]
    DUAL -- no --> CANON
    A --> COL["collect_web_photos → photos/collected/ + digests.json"]
    BU --> CANON["canonicalize_ingredients"]
    COL --> CANON
    CANON --> PHOTO["prepare_photo_candidates"]
    PHOTO --> CARD["photo card"]
    CARD --> YAML["write_paprika_yaml"]
    YAML --> CLEAN["recipe_cleanup_runs"]
```

Run-scoped staging keeps every extraction isolated:

```
runs/<slug>-<ts>/
├── page.dump                  # RedNote page
├── <host-slug>.md             # web text
├── <track>.subtitles.txt      # video flows
├── media/                     # video.mp4, cover.jpg, audio.wav
├── ocr/                       # OCR pipeline: even-spread sampling for text judging
│   ├── video-frames/          # frames the OCR model reads
│   └── sheets/                # 4×4 contact sheets for OCR judging (disposable)
└── photos/                    # photo pipeline: everything the card consumes/produces
    ├── video-frames/          # frames sampled for the photo card (head/tail windows)
    ├── collected/             # web harvest + digests.json
    ├── candidates/            # the final card: candidate-1..5.jpg
    └── previews/              # ranking downscales
```

Local-first by design: RedNote and YouTube use local yt-dlp (no MCP server), the RedNote share-link resolve retries twice (3 s then 30 s) against transient throttling, and Apify/Browser Use are reachable only from the web flow. Failure handling is fail-fast with no silent fallbacks.

</details>

## Further Exploration

- [dsh-plugin-image-tools](https://github.com/johncarsalade/dsh-plugin-image-tools) — the photo-picker dependency.
- [Paprika Recipe Manager — import](https://www.paprikaapp.com/help/v4/mac/settings/#importrecipes) — importing the saved YAML.
- [docs/tools.md](docs/tools.md) — the complete tool reference.
- [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md) — icon attribution (Tabler Icons, MIT).

## Model Experience

The plugin's models receive exactly the collected evidence, never invented content: the note/page title and description, subtitle text, ASR transcript, OCR text, page markdown, and the photo candidates (frames, cover, harvested images) the vision model ranks. Media and text sent off-machine: OpenRouter receives audio for ASR, frames and photos for OCR and photo ranking; Apify receives the web page URL; Browser Use opens the page in a remote browser for the dual-units capture; RedNote and YouTube media are fetched by local yt-dlp. Recipe YAMLs are written to the session workspace only.

## Known Limitations and Deferred Work

- RedNote supports share links only (`xhslink.cn` / `xhslink.com`), not full note URLs.
- The web flow is paid per fetched page (Apify) and dual units cost Browser Use credits; a missing Browser Use key soft-skips to single-system units.
- Photo ranking spends OpenRouter vision calls on every extraction with photos.
- Fail-fast design: the only automatic retry is the RedNote resolve step (3 s then 30 s).
- Deferred: an invariant test script for the photo pipeline; re-running the web photo regression pages; parsing of `about 1 cup…` qualifiers and can/jar counts.

### Dev Note

The repository layout, hard rules, configuration defaults, and the redeploy workflow (`set_plugin` in-place reload, or an app restart) are documented in [AGENTS.md](AGENTS.md). Commit messages use `feat:` subjects with one-line bullets ending in periods.
