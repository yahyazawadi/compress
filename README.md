# Video Prep

Minimal in-browser FFmpeg WASM tool for pre-encoding 1080p SDR iPhone clips before uploading to X.

## Run locally

```bash
node server.mjs
```

Open `http://localhost:4173`. The server sends the `COOP`/`COEP` headers required for multi-threaded `ffmpeg.wasm`.

## Deploy

Drop this folder onto Cloudflare Pages or Netlify. `_headers` configures `COOP`/`COEP` automatically so multi-threading works on mobile over HTTPS.

## Notes

- Preserves portrait vs. landscape orientation (never squashes vertical video).
- Uses Lanczos downscaling, optional light `hqdn3d` denoise, constant frame rate (30 or 60 fps), BT.709 color tags, `yuv420p` H.264, stereo 192k AAC, and `+faststart`.
- Requests Screen Wake Lock during encoding and clears WASM virtual files after export.

