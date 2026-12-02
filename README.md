# gym-booker

Books OTO Fitness classes on bsport the instant their booking window opens, for several accounts,
and sends a Telegram message with the result. Runs for free on GitHub Actions; the weekly schedule
is edited from a small web page (`docs/index.html`, served by GitHub Pages).

## How it works

- Talks straight to the bsport API (the same calls the bsport website makes): no browser, ~150–650 ms per request.
- Every 30 min a GitHub Actions run checks which wanted classes open in the next 65 min.
  bsport reports each class's exact opening moment (`booking_window_start_datetime`;
  functional classes open 14 days before, yoga 10), so the bot does not guess.
- ~2 min before: logs in all accounts, picks the payment pack valid on the class date, skips anyone already booked.
- ~20 s before: syncs to bsport's server clock (measured to ~0.1 s).
- From 0.4 s before the opening it sends a booking request every 100 ms (4 at most in flight). Before the
  opening bsport answers error `2020` and books nothing, so these early tries are harmless. It stops on success,
  after 25 s, or when every candidate class is full.
- **Wrong time / missing class:** if the chosen time doesn't exist that day, the closest class with the same activity
  within `maxShiftMinutes` is used (several classes at the same hour are all candidates). If there is none, nothing is done.
- Results go to Telegram and to `status.json` (shown on the config page).

## Commands

```bash
node src/booker.mjs --plan       # list the coming openings, book nothing
node src/booker.mjs --dry-run    # wait for openings in the next 65 min and simulate (no booking request)
node src/booker.mjs              # real run
node src/booker.mjs --test <offerId> --account mamma   # book an open class now, then cancel it
```
Credentials come from `.env` (see `.env.example`) locally, and from repository secrets on GitHub.
The schedule (`config.json`) and the results (`status.json`) live in the private repo
`FedeSimoncini/gym-booker-config`, checked out into `cfg/` (locally: `git clone … cfg`).
`--probe` fires real requests with real timing at a class whose window is >20 min away, so it can't book.

## Setup on GitHub

1. Create the repository (public: Actions minutes and Pages are free and unlimited; the passwords stay in
   encrypted secrets, never in the code), then push this folder.
2. **Settings → Secrets and variables → Actions** → add `MAMMA_EMAIL`, `MAMMA_PASSWORD`, `PAPA_EMAIL`,
   `PAPA_PASSWORD`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_IDS`.
3. **Settings → Pages** → Source: *Deploy from a branch*, branch `main`, folder `/docs`.
4. Create a fine-grained token limited to **gym-booker-config only** with **Contents: Read and write**. Store it as
   the `CONFIG_TOKEN` secret, and open the page once as `https://fedesimoncini.github.io/gym-booker/#k=<token>`
   (the page saves the key and removes it from the address bar). Because the token only reaches the private config
   repo, a leaked link can change the schedule but never the code that holds the passwords.
5. **Actions → book → Run workflow → plan** to check that everything works.

## Telegram

1. In Telegram talk to **@BotFather** → `/newbot` → copy the token.
2. Each person who wants the notifications opens the new bot and presses **Start** (or add the bot to a family group).
3. Open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy each `"chat":{"id": …}` into
   `TELEGRAM_CHAT_IDS`, separated by commas (a group id is negative).

## Notes

- GitHub disables scheduled workflows after 60 days without commits; the bot touches `status.json` weekly to prevent that.
- GitHub scheduled runs are best-effort and occasionally late by more than 30 min. For a stronger guarantee, add a
  free cron-job.org job that calls the `workflow_dispatch` API at e.g. 25 min before each opening, or run
  `node src/booker.mjs` from cron on an always-on machine (e.g. Oracle Cloud Always Free).
- A new account is added in `config.json` → `accounts` (key → name) plus `<KEY>_EMAIL` / `<KEY>_PASSWORD` secrets.
