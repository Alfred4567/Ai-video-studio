# VibeMval

A local AI video studio. Everything runs on your computer; AI features call the providers you connect with your own keys.

| Feature | What it does | Needs |
|---|---|---|
| Video clipper | Upload a video (or import a YouTube link you have rights to), find the best moments, reframe to 9:16 / 1:1 / 4:5 / 16:9, burn in captions, download MP4 clips | FFmpeg. AI picking and captions need `OPENAI_API_KEY`. Without it, clips are found by detecting pauses. YouTube import needs `yt-dlp` |
| Image generator | Prompt to image, 1-4 variations, download | `OPENAI_API_KEY` (recommended). Without it a free third-party fallback is used |
| Video generator | Prompt (and optional first-frame image) to video | `REPLICATE_API_TOKEN` |
| Editor | Multi-clip timeline, trim, split, speed, color (brightness, contrast, saturation, gamma, shadows, highlights, temperature, hue, vignette, blur), transform (zoom, pan, rotate, flip), text overlays, music tracks with fades, export MP4 | FFmpeg |
| Library | Every upload and output, with download and delete | none |

## Run it

1. Install **Node.js 18 or newer** (https://nodejs.org) and **FFmpeg** (https://ffmpeg.org/download.html, or `brew install ffmpeg`, `winget install ffmpeg`, `sudo apt install ffmpeg`).
2. In this folder, copy `.env.example` to `.env` and add your keys.
3. Run `node server.js` and open http://localhost:3000.

No `npm install` is needed. The app has no dependencies.

## Optional: YouTube import

Install `yt-dlp` (https://github.com/yt-dlp/yt-dlp#installation, or `pip install yt-dlp`, `brew install yt-dlp`). Only import videos you own or have permission to use, and follow YouTube's terms. If import fails, download the file yourself and upload it.

## Video generation setup

1. Create a Replicate account, add billing, and copy an API token.
2. Put it in `.env` as `REPLICATE_API_TOKEN`, restart.
3. The default model is `minimax/video-01`. To use another model, set `REPLICATE_VIDEO_MODEL` and `REPLICATE_VIDEO_INPUT` to match that model's input names (see the model's API tab on Replicate).

Generations cost money on your provider account. The app shows no price estimates because prices belong to the provider.

## Notes and limits

- The browser preview approximates the look. The exported file is rendered by FFmpeg and is the source of truth (shadows, highlights, temperature and gamma only show up in the export).
- Browsers preview mp4, webm and most H.264 mov. Other formats upload and export fine but may not preview.
- The server listens on 127.0.0.1 only and has no login. Do not expose it to the internet as is.
- Data lives in `data/`. Delete items from the Library tab or remove the folder.
- Provider calls (OpenAI, Replicate) are written to the published APIs, but I could not run them without keys. Test each with a short prompt first.
