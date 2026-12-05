# Higher Music Platform — Backend

Phase 1: audio upload + streaming + artist profiles + fans tip/buy via Paystack (20% platform cut).

- `server.js` — Node built-ins only (node:http, node:sqlite, node:crypto, global fetch). Port 8855.
- `higher.db` — SQLite: users, sessions, artists, tracks, transactions.
- `uploads/` — audio files, cover art, avatars (track_<id>.<ext>, cover_<id>.<ext>, avatar_<uid>.<ext>).

## Run

```
node server.js
```

## Paystack

Reads `PAYSTACK_SECRET_KEY` + `PAYSTACK_PUBLIC_KEY` from `/root/omnicrm/apps/api/.env` or env vars.
When keys are absent, `/checkout` returns `503 {demo:true}` and the app shows a demo-mode notice.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| POST | /auth/register | email, password, display_name, role (`fan`\|`artist`) |
| POST | /auth/login | returns token |
| GET | /me | user + artist profile |
| POST | /artist/profile | stage_name, bio, genre (flips role to artist) |
| POST | /artist/avatar?ext= | raw image body (jpg/png/webp), Bearer token |
| POST | /tracks/upload?title=&genre=&price=&ext= | raw audio body (mp3/m4a/wav/ogg/aac), Bearer token |
| POST | /tracks/:id/cover?ext= | raw image body, owner only |
| POST | /tracks/:id/delete | owner or admin |
| GET | /tracks?q=&genre=&sort=latest\|plays | listing |
| GET | /artists | artist list with counts |
| GET | /artists/:id | profile + tracks |
| GET | /tracks/:id/stream | audio with HTTP Range support (iOS-safe) |
| GET | /tracks/:id/cover · /artists/:id/avatar | images |
| POST | /tracks/:id/play | increments plays |
| GET | /payconfig | enabled + public key + cut % |
| POST | /checkout | `{kind:'tip', artist_id, amount}` or `{kind:'buy', track_id}` → Paystack authorization_url |
| GET | /pay/verify?ref= | verifies with Paystack, records transaction (idempotent by ref) |
| POST | /webhook/paystack | HMAC-SHA512 signature check, records transaction |
| GET | /tracks/:id/download | free = anyone; paid = owner/admin/purchaser only (402 otherwise) |
| GET | /artist/dashboard | own tracks, tips, sales, plays |
| GET | /admin/summary | admin-only platform stats |

Money: amounts in naira (integer), Paystack in kobo (×100). Platform cut 20%: `fee = round(amount*0.2)`, artist net = amount − fee.
