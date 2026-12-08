# Relay storage (Cloudflare R2) and Kaggle rendering

The relay keeps finished videos in a Cloudflare R2 bucket and can start renders on Kaggle. Both are optional: without R2 the `/api` storage routes answer 503 and everything else keeps working.

## 1. Cloudflare R2

1. Cloudflare dashboard, **R2 Object Storage**, **Create bucket** (any name, for example `fbx-animator`). R2 has a free tier (10 GB storage, no download fees).
2. **R2, Manage API tokens, Create API token**. Permission: **Object Read & Write**, scoped to that bucket. (To let the relay set lifecycle and CORS rules itself, choose **Admin Read & Write** instead; otherwise the relay just logs that it could not and relies on its own sweep.)
3. Copy the **Account ID** (R2 overview page), the **Access Key ID** and the **Secret Access Key** (shown once).
4. Set these environment variables on the relay host, then restart it:

| Variable | Meaning |
| --- | --- |
| `R2_ACCOUNT_ID` | Cloudflare account id |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | the API token pair |
| `R2_BUCKET` | bucket name |
| `R2_ENDPOINT` | optional, default `https://<account>.r2.cloudflarestorage.com` |
| `VIDEO_TTL_HOURS` | optional, default `48` |

`GET /api/status` (with the relay token) shows `r2.configured`.

The GitHub backend uploads to R2 from the workflow, so add the same four values (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`) as repository secrets as described in `docs/rendering.md`.

### Retention (48 hours)

- At startup and then every hour the relay deletes `videos/*` older than `VIDEO_TTL_HOURS`, `jobs/*` (uploaded packages) older than 24 h and `status/*` older than 72 h. A video therefore lives at most about 48 h plus up to one hour.
- It also tries to install bucket lifecycle rules (videos 2 days, jobs 1 day, status 3 days) as a second safety net. This needs a token that may change bucket settings; if not allowed, the failure is logged and ignored.
- Download a video before it expires. The app shows the expiry time next to each video.

### CORS

The app downloads and uploads straight from/to R2 with presigned URLs. The relay installs a permissive CORS rule (any origin, GET/PUT/HEAD) at startup, again best effort. If your token cannot do that, add the rule by hand: bucket, **Settings, CORS Policy**, allowed origins `*`, methods `GET, PUT, HEAD`, allowed headers `*`. The Android app uses the native downloader and does not need CORS; the browser/Electron versions do.

## 2. Kaggle (free GPU notebook)

Kaggle renders one video at a time on a free notebook with a time limit per session, so it suits occasional long renders.

1. Create a Kaggle account and **verify your phone number** (Settings, Phone verification). Without it notebooks cannot use the internet, and the render needs internet to fetch the package and upload the result.
2. Kaggle **Settings, API, Create New Token** gives a `kaggle.json` with your `username` and `key`.
3. On the relay host: `pip install -r relay/requirements.txt` (Python 3.9+; the `kaggle` command must be on the relay's `PATH`). The file also lists `six` and a few other packages that some kaggle releases forget to declare (without `six` the push fails with `No module named 'six'`). On Render, set the build command to `npm install && pip install -r requirements.txt`.
4. Set `KAGGLE_USERNAME` and `KAGGLE_KEY` on the relay and restart.

The relay creates a private notebook named `<username>/fbx-animator-render`, with internet and GPU enabled, and pushes it for every render, replacing the previous version. Only one Kaggle render can run at a time: starting another while the last one is queued/rendering (and less than 12 h old) answers HTTP 409. Follow progress in the app's job list, or at `https://www.kaggle.com/code/<username>/fbx-animator-render`.

## 3. Troubleshooting

| Symptom | Cause |
| --- | --- |
| `R2 is not configured` (503) | one of the R2 variables is missing |
| `HTTP 403 SignatureDoesNotMatch` / `AccessDenied` | wrong secret, token scoped to another bucket, or wrong account id |
| `R2 lifecycle rules not applied` in the log | token lacks bucket admin rights; harmless, the sweep covers it |
| Browser download blocked by CORS | add the CORS rule from the section above |
| `The kaggle CLI is not installed` | run `pip install -r relay/requirements.txt` on the relay host and make sure `kaggle` is on `PATH` |
| `401 Unauthorized` from kaggle | wrong `KAGGLE_USERNAME` / `KAGGLE_KEY`, or the token was revoked |
| Kaggle notebook cannot download or upload | phone verification missing (internet disabled) |
| `Kaggle is still rendering ...` (409) | wait for the running job; if it is stuck, cancel it on kaggle.com |
| Presigned link says `Request has expired` | links last 1 h (downloads) to 24 h (Kaggle jobs); ask the relay for a new one |
