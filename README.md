# Water Pact

An installable water tracker for two friends (up to eight) who keep each other
accountable. Each person logs their own drinks; everyone in the pact sees each
other's glass fill up, can send a nudge, and shares a team streak.

It is a web app that installs to the home screen on iPhone and Android. There is
nothing to download from an app store. Each person signs up with an email and a
password, so the same log shows up on any phone or browser they log in on.

## How a pact works

- Everyone is always in exactly one pact: on their own at first, or with friends.
- Each person has a permanent invite link. A friend who opens it and signs up
  lands in the same pact. A friend who already has an account is asked whether
  to join, and moves across with their log.
- Because joining *moves* you, there is nothing to leave first and no way to be
  in a pact twice. Leaving, or being removed by someone in the pact, puts you
  back on your own with your log intact.

## Put it online

You need two free things: a Supabase project (the shared database) and a static
host (GitHub Pages, Vercel, Netlify or similar).

1. **Database.** Create a project at supabase.com. Open **SQL Editor**, paste all
   of `supabase/schema.sql`, and run it.
2. **Sign-up.** In **Authentication → Sign In / Providers → Email**, turn off
   **Confirm email**. Supabase's built-in mail service only delivers to the
   project's own team, so with confirmation on nobody else could finish signing
   up. (To keep confirmation, connect your own mail service under
   **Authentication → Emails → SMTP** instead.)
3. **Connect the app.** In the project's **Settings → API**, copy the Project URL
   and the *publishable* key into `config.js`. That key is designed to ship
   inside apps. Never put a secret or service-role key there.
4. **Host it.** Publish this folder as a static site. Only these are needed:
   `index.html`, `styles.css`, `config.js`, `sw.js`, `manifest.webmanifest`,
   `js/` and `icons/`.
5. Open the site on your phone, sign up, add it to your home screen and share
   your invite link.

Two things to check once:

- In Supabase **Settings → API → Exposed schemas**, `water_pact` must not be
  listed (it is not by default). The app only needs `public`.
- `index.html` carries a security policy that lets the app talk to one
  Supabase project only. Put your own project's address in `connect-src` there
  (the same address as in `config.js`).

### Releasing an update

Change `VERSION` at the top of `sw.js` (and `APP_VERSION` in
`js/ui/settings.js` and the version in `package.json`, to match). Phones then download the whole new version and switch to
it in one step: when the app is opened or returned to, and not while someone is typing,
has a sheet open or can still press Undo (`js/updates.js`). Without that change, installed
phones keep running the files they already have.

## Develop

```bash
npm install
npm run dev     # http://localhost:4173, backed by an in-memory Postgres running the real schema
npm test        # logic, storage, sync, API client and database tests
npm run icons   # regenerate the icon PNGs
```

`npm run dev` needs no Supabase project. Its data resets on restart.

## How it works

- `supabase/schema.sql` keeps every table in a private schema the API does not
  expose. Phones call only the `wp_*` functions, and each one works out who is
  calling from their login, never from anything the phone sends. Without a
  login the only thing that can be read is the first names behind an invite code.
- `js/auth.js` signs people up and in through Supabase Auth and keeps the login
  fresh. `js/api.js` talks to the database functions and validates every answer.
- `js/logic.js` and `js/model.js` are pure: units, time zones, pace, streaks and
  the view model.
- `js/goal.js` powers "Work out my goal": about 35 ml per kg of body weight plus
  roughly a litre per hour of weekly exercise, spread over the week. The weight
  typed in is used for the sum only and never saved or sent.
- `js/sync.js` queues changes made offline and sends them when the connection
  returns. Drinks carry a phone-generated id, so a retry never double-logs. A busy
  server never costs a drink: a change is only given up on after a full day of
  busy answers. Drinks still waiting at logout stay on the phone and are sent
  when the same person logs in again; someone else logging in drops them. Two
  tabs open at once join their queues, and each remembers the changes it has
  sent, so neither loses nor repeats the other's drinks.
- Every drink added shows "Added 250 ml" with an Undo button, and each of your
  own drinks in today's list has a × to remove it.
- The main screen charts the last 7 days, and "See past days" opens 7 days, 30 days
  or 10 weeks: totals together and per person, daily averages, how often each goal
  was hit, and every day in a list. Ten weeks is as far back as phones are sent.
- A changed goal counts from today on. Earlier days stay judged against the goal
  they had, so a drink that syncs late never changes how an earlier day went.
- `sw.js` caches the app's own files so it opens without a connection.
- iPhones keep a home-screen app's storage separate from Safari's. Someone who
  signed up in the browser and installed afterwards just logs in again in the
  installed app.
- Upgrading from version 2 (device keys, no accounts): running the new
  `schema.sql` sets the old tables aside as `water_pact_v2` instead of deleting
  them, and everyone starts fresh with an account. Once nobody needs the old
  data, remove it with `drop schema water_pact_v2 cascade;`.

## Known limits

- No push notifications yet: a nudge shows the next time the friend opens the app.
- On Supabase's free plan, a project with too little activity for a week is
  paused and the app shows "offline". `.github/workflows/keep-awake.yml` runs
  `scripts/keep-awake.mjs` once a day to prevent that, and GitHub emails you if
  a run fails. If the project does get paused, nothing is lost: press
  **Restore** on it in the Supabase dashboard.
- A forgotten password cannot be reset by email yet, because that needs a mail
  service connected to the Supabase project. Until then, the project owner can
  delete the account under **Authentication → Users** and the person signs up
  again (their log is lost).
- With email confirmation off, someone can sign up with an address that is not
  theirs. It gives them nothing but an empty account, but it does mean an
  address is not proof of who someone is.
- Anyone holding an invite link can join that pact (up to 8 people) and see its
  water log. People in the pact can remove someone who should not be there;
  doing so gives everyone who stays a new invite link, so the old one stops working.
- The database protects itself with ceilings: 8 people per pact, 60 drinks per
  person per day, and drinks older than 120 days are pruned.
- The login lives in that browser's storage. On GitHub Pages every site under
  the same account shares one address (`name.github.io`), so another site
  published from that account could read it. Use a custom domain if you host
  other pages there that you do not fully trust.
- Not yet tried on a physical iPhone or Android phone; tested in a
  phone-sized desktop browser.
