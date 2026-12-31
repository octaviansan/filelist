# FileList for Stremio

## Cloudflare Workers

Use the existing GitHub repository with **Workers & Pages → Create → Import a repository**. Select `main`, keep the repository root and use the Worker name `filelist-stremio-addon`. The deploy command is `npx wrangler deploy`. The checked-in configuration creates a SQLite-backed Durable Object on the Workers Free plan. No custom domain or paid plan is needed.

In the Worker's **Settings → Variables and Secrets**, save each of these as a **Secret** and deploy the changes. Until all required credentials are present the Worker returns HTTP 503. Keep the values out of build variables, Git and logs.

- `ADDON_TOKEN`
- `FILELIST_USERNAME`
- `FILELIST_PASSKEY`
- `TORBOX_API_KEY`

Use the matching Render service's credentials or a separate random addon token of 32 to 128 URL-safe characters. Keep the addon token in a password manager. The Worker uses its own HTTPS address, so omit `PUBLIC_URL` and `RENDER_EXTERNAL_URL`.

Open `/healthz` on the deployed host to check readiness. Then open the root URL and paste only `ADDON_TOKEN`. Choose **Test FileList** to verify FileList and TorBox before installing. The Worker requires TorBox so a missing key cannot expose a tracker link to Stremio. The HTTP tracker option only affects native playback on Node. Search again if a cached catalog item expires.

Select **Install in Stremio** or paste the private manifest URL into Stremio. Anyone with that link can use the addon. Keep it private. Only use media you are authorized to access.

### Private TorBox links

FileList redirects safe HTTPS links directly to the player. If a link contains the TorBox key, only the authenticated Cloudflare Worker can fetch it from a recognized TorBox host. Video then passes through the Worker without caching or buffering the entire file. This uses Workers and Durable Objects resources and is subject to Cloudflare limits. Render does not relay video. Links containing the FileList passkey or addon token remain blocked.

### Checking playback

If Stremio keeps loading, return to the setup page and choose **Test FileList**. The authenticated result shows the last playback attempt from the past hour. A redirect means the addon issued a video link. A private video response means TorBox returned media headers to the Worker. It cannot confirm whether the player received the first frame. The Worker retains one timestamp and status code, overwritten by the next attempt. It keeps titles, private links, IP addresses and credentials out of this record.

### Embedded subtitles

Stream cards show embedded subtitle languages when identified, for example **Embedded subs 🇷🇴 RO · 🇬🇧 EN**. Romanian and English appear first. A missing label means the tracks could not be verified. **No embedded subs** means the file's track list was read and contained no subtitle tracks. Separate subtitle files, burned-in captions and audio languages are excluded.

The addon uses explicit track metadata where available. On Cloudflare it can also check up to four matching videos from the first 100 items in your TorBox library per search. It reads at most four 64 KiB ranges per file for Matroska, WebM or MP4-family containers. The checks share a 2.4 second timeout and use TorBox and Cloudflare resources. Results are cached in memory by file or episode for up to six hours. These checks never submit torrents or contact a separate subtitle service. Reopen the title after a file becomes available in your account to refresh the list.

### Render backup

The original Node entry point and Render configuration remain available. Host changes require a new private installation URL. Keep the Render URL somewhere private and switch back manually if needed. Use one installation at a time to avoid duplicate results. Switching hosts does not restore an exhausted Render quota.

### Local checks

With Node 24, run `npm ci && node --test` and `npx wrangler deploy --dry-run`. For local Worker development, copy `.dev.vars.example` to `.dev.vars`, fill in test credentials, and use `npx wrangler dev --local-protocol https`. The secret file is ignored by Git.

## Node and Render setup

A personal Node.js addon for FileList.io. It provides movie and TV search catalogs, IMDb stream lookups, and matching files for individual episodes in common season packs. Render hosts the addon. Your Stremio client handles torrent playback.

## Upgrade on Render

1. Deploy the latest commit on the linked branch. The included Blueprint creates a random `ADDON_TOKEN` when synced. On an existing manual service, add this variable in **Environment** if absent. Use a new random value of 32 or more characters. Save and deploy.
2. Keep `FILELIST_USERNAME` and `FILELIST_PASSKEY` in Render. If you have tried the old version with the previous domain, consider rotating the passkey and updating other clients that use it. The obsolete `FILELIST_API_URL` variable is ignored.
3. Open your HTTPS service URL ending in `/configure`. Verify the address before entering anything. Paste only the **addon token**, then click **Test FileList**. This checks an authenticated API request without downloading a torrent.
4. Remove the old addon from Stremio. Click **Install in Stremio** or paste the copied private link in the Addons search field. The bare `/manifest.json` is for setup and compatibility with old health checks. It cannot perform searches.
5. Open a movie or choose an episode in Stremio's standard Cinemeta catalog. Return to the setup page and click **Test FileList** again to see the last lookup summary for this server process.

## Fresh install

Create a Render web service using the included Blueprint. Set the two FileList variables when prompted. Keep secrets in Render, even if your repository is private. Follow the setup steps above. On a free service the first request after inactivity may time out. Open the setup page to wake it, then reopen the title.

## TorBox (optional)

Set `TORBOX_API_KEY` in Render and redeploy. FileList searches stay the same, but streams now point at your addon (`/<private code>/play/<id>/<file>`). When you press play, the addon uploads the release's `.torrent` to TorBox (not a magnet, since the release is private), waits for it, and redirects Stremio to a TorBox CDN link. Releases already cached on TorBox are marked ⚡ and listed first. Neither your FileList passkey nor your TorBox key reaches Stremio.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TORBOX_API_KEY` | unset | Enables TorBox. Unset to return to direct torrent streams. |
| `TORBOX_ONLY_CACHED` | `0` | `1` hides releases that TorBox would have to download first. |
| `TORBOX_WAIT_SECONDS` | `20` | How long a play request waits for TorBox. After that it returns `tb_pending`; press play again. |

TorBox limits uncached additions per hour, and the `.torrent` contains your FileList passkey, so TorBox's servers will contact the tracker with it. Check FileList's rules on debrid services and seeding first. The TorBox error codes start with `tb_`; **Test FileList** also reports whether the key works.

## Privacy and playback

- Treat the installation link as a password. It contains a derived access token. Anyone who obtains the link can make requests using your account and may obtain your passkey from the personal tracker URL in a direct stream. Stremio may sync or cache addon URLs and stream information. Never share stream JSON, install links, environment values or unredacted logs.
- Rotate `ADDON_TOKEN` and reinstall to revoke old installation links. If a tracker URL or private link leaked, also rotate your FileList passkey and update your clients. Rotating only the addon token cannot revoke a copied tracker key.
- The addon uses HTTPS Basic authentication at the fixed FileList.io API origin. It only requests torrent metadata from the HTTPS FileList download endpoint. It never follows tracker redirects and adds no DHT nodes or public trackers. The application logs only counts, media type, time and error codes. Hosting infrastructure can log request paths.
- Direct streams include a FileList tracker from the torrent, an info hash and a video file index. HTTPS trackers are preferred. If a torrent only lists HTTP trackers, the default link leads to the FileList release page. Enabling the HTTP option creates a different installation link and may transmit your passkey in plaintext. Prefer HTTPS.
- A match does not guarantee playback. Some peers do not exchange metadata, and the addon cannot control client-side peer discovery, client identification or seeding. Use only material you have permission to access. Confirm your client and seeding practices meet your tracker’s rules before starting a stream.
- Lookups can request metadata for up to four releases, even when you do not play them. A release marked **Open release** opens its details in your browser when no usable direct stream was found. For season packs use a specific episode from the standard catalog. FileList search cards depend on the in-memory cache and may need a fresh search after the service sleeps.

## Troubleshooting

| Result | Next step |
| --- | --- |
| `token_missing` or `wrong_token` | Check the separate `ADDON_TOKEN` variable and confirm Render deployed the updated environment. |
| `api_401` or `api_403` | Verify the API passkey and username. A 403 can also indicate a host restriction. |
| `api_403_html` or `api_200_html` | A web page was returned instead of API data. Check whether FileList permits access from your hosting provider. |
| `api_429` or `hourly_limit` | Wait before retrying. Other applications can consume the same account quota. |
| Zero matches | Try another IMDb title or use FileList search. IDs such as TMDB IDs are not resolved automatically. |
| `http_only` | No supported HTTPS tracker was present. Use the release link or review the HTTP warning before reinstalling. |
| `episode_unmatched` | No video in the release could be confidently matched to that episode. |
| `torrent_*` | The search succeeded but the metadata request or parsing failed. Check the code in the last lookup summary. |

## Development

Use Node 22. Run `npm ci`, `npm test`, and `npm start`. Tests use simulated FileList responses. For local testing, set the three variables above in an untracked `.env` file, set `HOST=127.0.0.1`, and visit `http://127.0.0.1:7000/configure`. The app uses Render's `PORT` when set. `/healthz` checks the process without contacting FileList.
