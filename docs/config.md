# Plugin row config

Settings of the `recipe-extractor` plugin row, editable in the Plugins page. Every key has a default; the plugin works with no configuration.

## Models and ranking

| Key | Default | Meaning |
| --- | --- | --- |
| `asrModel` | `qwen/qwen3-asr-1.7b` | OpenRouter model for audio transcription |
| `ocrModel` | `perceptron/perceptron-mk1` | Vision model that judges OCR contact sheets and transcribes recipe text from frames |
| `photoModel` | `qwen/qwen4-35b-a3b` | Vision model that ranks photo candidates |
| `photoParallel` | `8` | Parallel waves for the first-round photo ranking; latency-routed via `provider.sort: latency` |

## Paths and binaries

| Key | Default | Meaning |
| --- | --- | --- |
| `tempDir` | `.recipe-extractor` | Scratch directory; each extraction writes under `<tempDir>/runs/` |
| `outputDir` | `recipes` | Directory for the Paprika YAML files |
| `ytDlpPath` | `yt-dlp` | yt-dlp executable |
| `ffmpegPath` | `ffmpeg` | ffmpeg executable |
| `ffprobePath` | `ffprobe` | ffprobe executable |

## Photos

| Key | Default | Meaning |
| --- | --- | --- |
| `photoMaxSize` | `1600` | Largest edge of the prepared square crops, in pixels |
| `photoMaxCount` | `5` | Card size: the thumbnail plus up to 4 more |
| `photoQuality` | `3` | JPEG quality of the prepared candidates |

## Frames

| Key | Default | Meaning |
| --- | --- | --- |
| `frameScale` | `1280` | Maximum frame width for extraction |
| `sheetScale` | `480` | Contact-sheet tile scale |

## Cleanup

| Key | Default | Meaning |
| --- | --- | --- |
| `cleanupKeep` | `3` | Newest runs kept by `recipe_cleanup_runs` |

## Browser Use (dual units, web recipes)

| Key | Default | Meaning |
| --- | --- | --- |
| `browserUseEnabled` | `true` | Enable the dual-unit capture |
| `browserUseBaseUrl` | `https://api.browser-use.com` | Browser Use API endpoint |
| `browserUseModel` | `bu-4.0-mini` | Browser Use model |
| `browserUseReasoning` | `low` | Reasoning level |
| `browserUseMaxWaitSec` | `240` | Maximum wait for a capture |
| `browserUseProxyCountryCode` | `null` | Direct connection; retries once via `us` on failure |
