# BD Stranger

Random stranger text chat (Bangla UI). Username + password only — no email/phone, no password recovery.
Mutual ❤️ favorite saves the person for later chat; unpair removes both sides and prevents rematch.
Gender + "কার সঙ্গে কথা বলতে স্বচ্ছন্দ বোধ করো" preference, hobby/interest tags matched first,
emoji picker, emoji profile icons, peer-to-peer images (WebRTC — never stored on the server),
block/report, admin dashboard, 18+ notice.

## Run locally
```
npm install
ADMIN_CODE=your-secret-code npm start
# open http://localhost:3000
```
Without `DATABASE_URL`, data is saved to `data.json` next to `server.js`.

## Deploy free: Supabase (database) + Render (hosting)

### 1. Supabase project
1. supabase.com → New project (Free plan). Name: `bd-stranger`. Set a database password and save it.
2. Project → **Connect** (or Settings → Database) → copy the **connection string** (URI).
   Use the **Session pooler** URI if the direct one fails from Render. Replace `[YOUR-PASSWORD]` with the DB password.
   The app creates its own table (`bd_stranger_state`) automatically — no SQL needed.

### 2. GitHub repo
Push this `app/` folder to a new GitHub repo (e.g. `bd-stranger`). Do not commit `data.json`.

### 3. Render web service
1. render.com → New → **Web Service** → connect the GitHub repo.
2. Settings: Runtime **Node**, Build command `npm install`, Start command `npm start`, Instance type **Free**.
3. Environment variables:
   - `DATABASE_URL` = Supabase connection string from step 1
   - `ADMIN_CODE` = a secret code only the owner knows (used once to claim admin)
4. Create Web Service. Render gives a free URL like `https://bd-stranger.onrender.com`.
   (Free tier sleeps when idle — first visit after a while takes ~30–60s to wake.)

### 4. Claim admin (do this before sharing the link)
Open the site, register your own account, then Home → "প্রোফাইল বদলাও / অ্যাডমিন সেটআপ" →
enter the `ADMIN_CODE` → "অ্যাডমিন হও". Only the first claim works; after that the code is useless.
Never share the code.

## Notes / limits
- Single-instance design: all state lives in one JSON document (file or one Postgres row).
  Fine for launch and moderate traffic; split into proper tables if it grows large.
- Images are WebRTC peer-to-peer: both users must be online in the chat; some networks
  (strict NAT) may block the direct connection — there is no TURN relay in the free setup.
- Render free + Supabase free: Supabase free projects pause after ~1 week of inactivity
  (unpause from the dashboard); Render free sleeps when idle.
- Custom domain can be added later in Render → Settings → Custom Domains.
