# Rendering long videos (GitHub Actions or Kaggle)

The app packs all scenes of a project into one `package.zip` and renders it off-device. Finished videos are stored in
Cloudflare R2 under `videos/<job>.mp4` (auto-deleted after at most 48 h) and, on the GitHub backend, also attached to
the draft release the package was uploaded to.

## GitHub Actions setup
1. Put the project in a GitHub repository and give the app a token that can create releases and dispatch workflows
   (`contents: write`, `actions: write`).
2. Add repository secrets (Settings > Secrets and variables > Actions):
   `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`.
   They are optional: without them the workflow still renders and attaches the mp4 to the draft release, but there is
   no progress status and the relay/app cannot list or download the video from R2.
3. Start a render in the app. The workflow `Render video` (`.github/workflows/render-video.yml`) runs as
   `Render <job id>`.

What runs in parallel: `plan` splits the timeline into `clamp(ceil(frames / 600), 1, 60)` chunks; every chunk renders
on its own runner (at most 20 at the same time, software WebGL in the runner's Chrome, 120 min limit each); `join`
concatenates the parts without re-encoding, mixes the audio cues (AAC 192k stereo) and publishes the result.
A 10-minute 30 fps video is 18000 frames = 30 chunks.

Public vs private repositories: standard runners are free and unlimited for public repositories. For private
repositories the minutes count against your plan (free plan: 2000 min/month, Linux 1x). Every chunk is billed
separately (rounded up to a whole minute) plus plan and join, so a 30-chunk job costs at least 32 minutes even when it
finishes quickly. Test first (below).

## Test with a short shot first
Render a 10-20 s scene (300-600 frames at 30 fps = one chunk) before a long project. It shows whether the scene looks
right in software WebGL, how long a chunk takes (see the chunk's "frame i/n ... left" log lines) and what it costs.

## Kaggle backend
The relay pushes a script kernel (`<KAGGLE_USERNAME>/fbx-animator-render`, internet on, GPU enabled) built from
`relay/kaggle/render_kaggle.py`. Notes:
- Needs `KAGGLE_USERNAME` and `KAGGLE_KEY` in the relay environment, and the R2 variables (the kernel downloads the
  package and uploads the video through presigned URLs, it never sees your R2 keys).
- The kernel installs Node and ffmpeg when missing and uses Chrome/Chromium if present, otherwise Playwright's Chromium.
  Browser GPU WebGL is tried first (`--gl auto`) and silently falls back to software.
- It renders up to 4 chunks in parallel (cpu count / 2). Only one Kaggle job runs at a time (same kernel name).
- Kaggle's log is the place to look when something fails; the final status (`done` / `failed` + reason) is also
  written to `status/<job>.json`.

## Where the files go (no Actions artifacts)
The workflows do not use Actions artifacts, so they never touch your Actions storage quota:
- `build-android.yml` publishes the APKs and the Windows exe as **Release assets**. A push to `main` or a manual run replaces the pre-release `latest-build`; publishing a Release attaches the files to that Release.
- `render-video.yml` re-downloads the render package in every job and passes the chunks to the join job as temporary Release assets (`part_<job>_<n>.mp4`) of the draft release (or of a temporary draft release when the package came from a bucket link). They are deleted when the join job ends; the finished `video_<job>.mp4` stays on the draft release.
The workflow token needs `contents: write` (already set in the files).

## Subtitles and the like & subscribe clip
Both live in the package, so no workflow change is needed. `manifest.subtitles` (cues on the whole video's timeline and the style) is burned into the frames by `render.js` inside every chunk. `manifest.promo` names `promo/<clip>`; `mux.mjs` joins the chunks and the audio first, then `promo.mjs` inserts the clip at the start, the middle and the end (one re-encode; without a promo the video is still copied).

## Troubleshooting
- Workflow not found: the file must exist on the repository's default branch.
- "Release has no asset named render_package.zip": the upload to the draft release did not finish.
- A chunk failed: open that matrix job; render.mjs reports the global frame number and aborts a frame after 120 s.
- Local test of the pipeline: `cd android/app/src/main/assets/www/renderer && NODE_PATH=/opt/npm-tools/node_modules npm test`
  and `python3 -I test/test_kaggle.py`.
