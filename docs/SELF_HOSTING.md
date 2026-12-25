# Self-hosting

Run your own openNutrition server, so every phone and browser in the house shares one diary. If you only
want the app on one Android phone, you need none of this: pick "Use on this phone only" in the app.

```mermaid
flowchart LR
  phone["Phone app<br>(Android, iPhone)"] -->|HTTPS| proxy["Reverse proxy<br>(Caddy, Traefik, nginx)"]
  browser["Browser / home-screen web app"] -->|HTTPS| proxy
  proxy --> app["openNutrition<br>Next.js, port 3000"]
  app --> db[("PostgreSQL 17")]
  app -. barcode lookups .-> off["Open Food Facts"]
  app -. optional .-> ai["Ollama or an AI provider<br>(meal photos)"]
  app -. optional, read only .-> gym["your openGym server"]
```

## What you need

- A machine with Docker and Docker Compose: a mini PC, a NAS, a Raspberry Pi 4/5 or a small VPS.
- An address with HTTPS if phones should connect from outside your home, or if you want the camera
  (barcode scanning) and push reminders in the browser. Both only work over HTTPS, except on localhost.

## Install


```bash
git clone https://github.com/DuarteSantos8/openNutrition.git && cd openNutrition
cp .env.example .env          # set POSTGRES_PASSWORD, APP_URL and OFF_USER_AGENT (your contact)
docker compose up -d          # PostgreSQL 17 + app on http://localhost:3000
docker compose --profile tools run --rm tools npm run db:seed   # bundled USDA foods + supplement labels
```

Open the app and create the first account; it becomes the admin (moderates contributed products and sets up
AI photos).

### Who gets in

You decide how the door works. Three ways:

| Setup | Set | What happens |
|---|---|---|
| Open | nothing (the default) | Anyone who reaches the server can create an account. Fine at home, not on the internet. |
| Invite only | `REGISTRATION_OPEN=false` | Everyone signs in. A new person needs an invite code from the admin: Settings, Account, Invites (or `npm run invite -- "Name"`). A code works once and runs out after 7 days. Use this when the server is reachable from the internet. |
| No sign-in | `LOGIN_REQUIRED=false` | No sign-in screen at all. Whoever opens the app is the one user. Only for a server that nothing but you can reach (home network, VPN). |

`LOGIN_REQUIRED=false` means exactly what it says: anyone who can reach the address reads and changes your
data. Never combine it with a public URL. On a server that already has accounts, the first admin becomes
"you". To go back to sign-in later, set a password in Settings, Account first, then remove the variable.

Optional local AI: `docker compose --profile ai up -d`, pull a vision model (`gemma3:4b` runs on a plain CPU,
about 1 to 3 minutes per photo), then pick it in Settings, AI meal photos. Details: [docs/ai-ollama.md](ai-ollama.md).

**Catalog-aware meal photo analysis (Yesifan fork).** For the server-side `openai-compatible`
provider, configure a vision model whose `/chat/completions` endpoint also supports native function
tool calls. The model can iteratively search this user's visible catalog, using ingredient names
and alternative terms rather than guessing a database match. When there is no suitable catalog
record it leaves the item unmatched. Similar foods and ingredient combinations are supported;
menu and order-receipt photos can also provide dish information.
The existing review and confirmation screen is unchanged, and no food reaches the diary until
confirmed. The same photo consent covers the necessary catalog suggestions sent to that provider.
The whole analysis still uses `AI_TIMEOUT_MS`. Set `AI_AGENT_MAX_ROUNDS` (default 10, minimum 2)
to bound model requests, including a final no-tool round; up to three independent correction
requests may follow. Parallel search calls reuse the usual scoped catalog search and a per-analysis
cache. Enable `AI_AGENT_DEBUG=true` to log search terms, hit counts, timing and validation errors;
leave it off if these details should not be retained in server logs.
Nutrition-label and text analysis, and other providers, keep their existing behavior.

### More foods

The seed is small on purpose (363 USDA Foundation foods, 14 supplement labels). For everyday use, download
[USDA SR Legacy and FNDDS](https://fdc.nal.usda.gov/download-datasets) (JSON) and the
[Swiss Food Composition Database](https://naehrwertdaten.ch) workbook into `imports/` and run:

```bash
docker compose --profile tools run --rm -v "$PWD/imports:/imports" tools sh -c '
  npm run import:usda -- /imports/FoodData_Central_sr_legacy_food_json_2018-04.json &&
  npm run import:usda -- /imports/surveyDownload.json &&
  npm run import:swiss -- /imports/Schweizer_Nahrwertdatenbank.xlsx &&
  npm run import:swiss-names -- /imports/fr.xlsx /imports/it.xlsx /imports/en.xlsx'
```

That adds about 14,000 foods. Packaged products come from Open Food Facts live on the first scan, or import a
filtered dump with `npm run import:off`. Licences and details: [docs/data-sources.md](data-sources.md).


## Prebuilt images

Every release is also on GitHub Packages, for amd64 and arm64 (a Raspberry Pi 4 or 5 works):
`ghcr.io/duartesantos8/opennutrition` (the app) and `ghcr.io/duartesantos8/opennutrition-tools` (seeding and
imports). To use them instead of building, put this next to `docker-compose.yml` as
`docker-compose.override.yml`:

```yaml
services:
  app:
    image: ghcr.io/duartesantos8/opennutrition:latest
    pull_policy: always
  tools:
    image: ghcr.io/duartesantos8/opennutrition-tools:latest
    pull_policy: always
```

Pin a version (`:0.3.0`) instead of `latest` if you want to decide when to update.

## Put it behind HTTPS

Any TLS reverse proxy works. With [Caddy](https://caddyserver.com), which fetches the certificate by itself:

```
nutrition.example.com {
    reverse_proxy localhost:3000
}
```

Then set these in `.env` and run `docker compose up -d` again:

```bash
APP_URL=https://nutrition.example.com
TRUST_PROXY=true
```

`APP_URL` is the address people open. Passkeys are bound to it, so decide it before people create accounts.


The Docker image runs the Next.js standalone server as a non-root user, applies migrations on start and has a
health check (`/api/v1/health`). Put it behind a TLS reverse proxy (camera access and push need HTTPS) and set
`APP_URL=https://…` and `TRUST_PROXY=true`. On the open internet also set `REGISTRATION_OPEN=false` and hand out
invite codes, and leave `LOGIN_REQUIRED` alone. Uploaded meal photos (only if users choose to keep them) live in the
`/data` volume. Backups: [docs/backup-restore.md](backup-restore.md).

Before opening it to other people: set `PRIVACY_OPERATOR` and `PRIVACY_CONTACT` so the privacy notice says
who runs the server.


## Update

```bash
git pull
docker compose up -d --build
```

Database migrations run by themselves when the app starts. Make a backup first: [backup-restore.md](backup-restore.md).

## When something is off

| What you see | What to check |
|---|---|
| Passkey sign-in fails | `APP_URL` must be exactly the address in the browser bar, with `https://`. |
| The barcode camera does not open in the browser | The page has to be on HTTPS (or localhost). |
| Barcode lookups find nothing | `OFF_ENABLED` is on and the server can reach openfoodfacts.org. Put a real contact in `OFF_USER_AGENT`, Open Food Facts asks every app to identify itself. |
| Everyone gets rate-limited at once behind a proxy | Set `TRUST_PROXY=true`, so the app sees each person's own address. |
| The phone app says the server does not answer | Open `https://your-address/api/v1/health` on the phone. If that fails, it is the network (VPN, Wi-Fi, DNS). |

All settings: [CONFIGURATION.md](CONFIGURATION.md).
