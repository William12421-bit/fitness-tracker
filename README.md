# Fitness Tracker

Track meals and macros, workouts, steps and weight on your phone and computer.

- **App:** a static website (this folder) hosted free on GitHub Pages, installable to the phone home screen and as a PC app.
- **Data:** stored in a free Supabase database. Only your signed-in account can read or change it (Row Level Security).
- **Offline:** the app opens and logs with no connection; changes sync automatically when you're back online, and edits made on two devices are merged.

## Setup

### 1. Supabase (database + login)

1. Sign up at <https://supabase.com> and create a **New project** (any name; pick the region closest to you; save the database password somewhere safe).
2. **SQL Editor → New query**: paste all of [`supabase/schema.sql`](supabase/schema.sql) and click **Run**.
3. **Authentication → Users → Add user → Create new user**: enter your email and a password, and tick **Auto Confirm User**.
4. **Authentication → Sign In / Providers**: turn **off** "Allow new users to sign up", so nobody else can create an account in your project.
5. **Project Settings → API Keys**: copy the **publishable** key (`sb_publishable_…`, or the legacy `anon` key). **Project Settings → Data API**: copy the **Project URL**.
6. Put both values in [`config.js`](config.js). Never use the `secret` / `service_role` key.

### 2. GitHub Pages (hosting)

1. Create a GitHub account and a new **public** repository (e.g. `fitness-tracker`). Free GitHub Pages requires a public repo. That's fine: the code and the publishable key aren't secret, and your data isn't in the repo.
2. Push this folder to it. `.gitignore` keeps `data.json`, `backups/` and the old desktop app out.
3. Repo **Settings → Pages**: Source **Deploy from a branch**, Branch **main**, folder **/ (root)** → Save. After a minute the app is live at `https://<username>.github.io/<repo>/`.

### 3. Install it

- **iPhone:** open the link in **Safari** → Share → **Add to Home Screen**.
- **Android:** open in **Chrome** → ⋮ menu → **Add to Home screen** / **Install app**.
- **PC:** open in **Edge** or **Chrome** → the install icon in the address bar (or menu → Apps → Install).

Sign in once on each device; it stays signed in.

## Good to know

- **Free-tier pause:** Supabase pauses free projects after about a week with no activity. Daily use keeps it awake; if it does pause, click **Restore** in the Supabase dashboard (no data is lost).
- **Backups:** Settings → **Export data** downloads a full copy at any time; **Import data** restores one (replacing what's in the app on all devices).
- **Updating the app:** push changes to GitHub; devices pick them up the next time the app is opened online.
