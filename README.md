# FileList.ro Stremio addon

A personal Node.js Stremio addon using the FileList.ro JSON API. It supports:

- FileList name search through Stremio's catalog search.
- IMDb-based stream lookup for movie and series detail pages.
- Series episode lookup using `SxxExx` when Stremio supplies `tt...:season:episode` IDs.
- Torrent info-hash extraction from FileList's authenticated `.torrent` download URL.
- Short search caching to reduce FileList API usage.

## Deploy online with Render (no local Node.js required)

This repository includes a `render.yaml` Blueprint for a Render web service. You do not need to run the addon on your PC.

1. Create a **private** GitHub repository. Do not make it public because this project is configured for your personal FileList account.
2. Upload the contents of this folder to that repository. Do **not** upload your `.env` file or your FileList passkey.
3. Sign in to Render and choose **New → Blueprint**.
4. Connect your GitHub account, select your private repository, and deploy the Blueprint.
5. Render will ask for `FILELIST_USERNAME` and `FILELIST_PASSKEY`. Enter your FileList account credentials there. These are stored as Render environment variables, not in the repository or Stremio URL.
6. Wait for the first deployment to finish. Render will provide a URL similar to `https://filelist-stremio-addon.onrender.com`.
7. Open `https://YOUR-SERVICE.onrender.com/manifest.json` in a browser. If the addon is running, it should return the Stremio manifest JSON.
8. In Stremio, open Addons → install by URL, and paste `https://YOUR-SERVICE.onrender.com/manifest.json`.

### Render Free tier note

The free web service can spin down after a period without requests. The first request after it sleeps may take a little while to wake it up. Free hosting is useful for trying the addon, but it does not guarantee instant 24/7 responses. Render's free-tier limits and availability can change.

## Run locally (optional)

1. Install Node.js 20 or newer.
2. Copy `.env.example` to `.env`.
3. Set `FILELIST_USERNAME` and `FILELIST_PASSKEY` in `.env`.
4. Run:

   ```bash
   npm install
   npm start
   ```

5. Open `http://127.0.0.1:7000/manifest.json` to check the manifest.
6. Install `http://127.0.0.1:7000/manifest.json` in Stremio.

## Configuration and security

- `FILELIST_USERNAME` and `FILELIST_PASSKEY` are required.
- `FILELIST_API_URL` defaults to `https://filelist.ro/api.php`.
- `CACHE_TTL_SECONDS` defaults to `300`.
- `MAX_RESULTS` defaults to `30`.
- Render provides the `PORT` environment variable automatically; the addon listens on it.
- Never paste your FileList passkey into Stremio, a public GitHub repository, or a chat. Treat it like a password. If it is exposed, change/rotate it in FileList if that option is available.

## Important notes / limitations

- The addon uses the FileList API rather than scraping authenticated HTML pages. The API has a documented limit of 150 requests per hour per user; caching helps but does not guarantee staying below that limit during heavy use.
- FileList's documented API offers name and IMDb searches, but no direct lookup-by-torrent-ID operation. The catalog result's stream handler therefore relies on its in-memory recent-search cache. Restarting the addon or opening an old catalog item can make that particular catalog stream unavailable; the IMDb stream integration is the preferred path.
- FileList category labels are used heuristically to distinguish series from movies in the search catalog.
- The addon returns torrent info hashes, not video files. Playback depends on Stremio's torrent-capable playback support and the torrent's swarm availability.
- Only use this with content you are authorized to access and download, and follow FileList's rules and your local law.

## API assumptions

The current implementation expects the FileList API to accept `action=search-torrents`, `type=name` or `type=imdb`, and JSON output, and to return an array containing fields such as `id`, `name`, `size`, `seeders`, `leechers`, `category`, and `download_link`. Those response details have not been verified against a live FileList account in this package. If the API response differs, the adapter in `src/index.js` will need adjustment.

The addon downloads torrent metadata using the authenticated `download_link` returned by the API, then extracts the info hash. Credentials are never placed in the Stremio manifest or returned stream objects.
