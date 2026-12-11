# galaxy-dfx-watch

Checks one Galaxy Theatres location every 5 minutes and sends web push alerts to a private
app when DFX (premium large format) showings appear, new DFX times are added, or an opening
weekend show is filling up.

- `galaxy-watch.mjs` reads the public showtimes pages and publishes the DFX listings.
- The list of movies, the devices to alert, and all keys live in a private Firebase project.
  Nothing personal is stored in this repo.
- Runs on GitHub Actions (`.github/workflows/watch.yml`). Needs the `FIREBASE_SERVICE_ACCOUNT` secret.

Test locally without Firebase: `TRACKED='[{"id":1,"title":"Some Movie","releaseDate":"2026-12-18"}]' node galaxy-watch.mjs --dry`
