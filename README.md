# poe-sale-watcher

Polls your Path of Exile trade listings and sends a **Telegram** message when one
disappears — i.e. it **sold or left the market**. Runs 24/7 as a Kubernetes
Deployment on the homelab cluster.

## How it works

Every `POLL_SECONDS`, it queries the official trade search for your account's
listings (`/api/trade/search` for PoE1, `/api/trade2/search` for PoE2, with the
**Seller Account** filter), snapshots the active listing ids, and diffs against the
previous poll:

- A listing that **vanished** → "sold / left market" Telegram alert.
- A listing that **reappears with a new id** (reprice/move) is de-duped — no false alert.

PoE has no real "your item sold" event, so a vanished listing is *inferred* as a
sale (could also be a manual unlist). Only **publicly-listed** items are visible.
The trade API returns at most **100 results**, so it watches your **top 100 listings
by price** (sorted most-valuable-first) — if you list more than 100 things, the
cheap overflow isn't tracked. The trade API is rate-limited, so polling is gentle
(≥60s) and backs off on 429.

## Telegram setup (one-time)

1. In Telegram, open a chat with **@BotFather** → send `/newbot` → follow prompts →
   copy the **bot token** (looks like `123456:ABC-DEF...`).
2. Open a chat with your new bot and send it any message (so it's allowed to DM you).
3. Get your **chat id**: message **@userinfobot**, or open
   `https://api.telegram.org/bot<TOKEN>/getUpdates` and read `"chat":{"id":...}`.
4. You now have `TELEGRAM_TOKEN` and `TELEGRAM_CHAT_ID`.

## Local test

```bash
cp .env.example .env   # fill in ACCOUNT, LEAGUE, GAME, TELEGRAM_*
npm run dry-run        # prints alerts instead of sending; baseline first cycle is silent
```

## Config

| env | required | notes |
|-----|----------|-------|
| `GAME` | – | `poe1` (default) or `poe2` |
| `LEAGUE` | – | exact league name, e.g. `Standard` |
| `ACCOUNT` | ✅ | exact account name incl. discriminator, `Name#1234` |
| `POESESSID` | – | optional cookie; improves reliability vs Cloudflare |
| `TELEGRAM_TOKEN` | ✅ | from @BotFather |
| `TELEGRAM_CHAT_ID` | ✅ | your chat id |
| `POLL_SECONDS` | – | default 180, min 60 |
| `CONTACT` | – | email put in the User-Agent (GGG asks for one) |
| `DRY_RUN` | – | `true` to log instead of send |

## Deploy (cluster)

One-time secret (kept out of git):

```bash
kubectl -n apps create secret generic poe-sale-watcher \
  --from-literal=ACCOUNT='Name#1234' \
  --from-literal=CONTACT='you@example.com' \
  --from-literal=TELEGRAM_TOKEN='123456:ABC...' \
  --from-literal=TELEGRAM_CHAT_ID='987654321' \
  --from-literal=POESESSID=''   # optional
```

Then apply `k8s/deployment.yaml` (or run the **Deploy Sale Watcher** workflow in the
kube-cluster repo). The image is built + pushed to
`ghcr.io/sgurgurich/poe-sale-watcher:latest` by this repo's Actions on push to main.
