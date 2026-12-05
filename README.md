# InternGrid Website

InternGrid is a standalone browser application for OJT interns. It tracks training hours, shifts, accomplishments, MOA company placements, and printable Daily Time Records. The website has its own Vite/TypeScript setup and does not depend on the Flutter app in the parent folder.

## Run locally

From this `website` directory:

```powershell
npm install
Copy-Item .env.example .env.local
npm run dev
```

Vite serves the app at `http://localhost:3000`. Keep that terminal process running while using the app, including while completing Google sign-in. The OAuth flow returns to the origin that started sign-in; if no local server is listening on that port, the browser shows `ERR_CONNECTION_REFUSED`.

Add the Supabase project URL and its public anon/publishable key to `.env.local`:

```dotenv
VITE_SUPABASE_URL=https://<project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<public-anon-or-publishable-key>
```

Never put a Supabase `service_role` key in this browser app. `.env.local` is local-only and must not be committed.

## Google OAuth configuration

The app uses Supabase Auth with the Google provider and redirects back to `window.location.origin`.

1. In Supabase, enable the Google provider and enter the OAuth client ID and secret from Google Cloud.
2. In Google Cloud, add the Supabase callback URL as an authorized redirect URI:
   `https://hrvrjauiprlbhveocsgd.supabase.co/auth/v1/callback`
3. In Supabase **Authentication > URL Configuration**, set the production site URL and add the URLs that will actually serve the app to the redirect allow list. For local development, add:
   - `http://localhost:3000/**`
   - `http://127.0.0.1:3000/**` if you open the numeric loopback URL
4. Add the deployed Vercel origin (for example, `https://<deployment>.vercel.app/**`) to the same allow list.

Use the URL printed by Vite. Do not start sign-in at one port and expect the callback to work at another. A connection-refused browser page means the callback origin has no running web server; restart `npm run dev` and retry.

## Build and deploy

```powershell
npm run build
npm run preview
```

The production bundle is written to `dist/`. Vercel uses `vercel.json` to route application URLs back to `index.html`; configure the same Supabase environment variables in the Vercel project settings. The public company directory is bundled from `companies.js`.

## Project map

| File | Purpose |
| --- | --- |
| `index.html` | Application screens, onboarding, dashboard, report preview, Settings, and dialogs |
| `src/main.ts` | UI rendering, event handlers, setup flow, settings, clock, history, and reports |
| `src/models.ts` | Shared TypeScript data models, defaults, and accent palettes |
| `src/workspace.ts` | Workspace creation, validation/normalization, and local browser persistence |
| `src/supabase.ts` | Supabase client configuration, Google OAuth, and sign-out |
| `src/sync.ts` | Workspace merge and synchronization with Supabase |
| `companies.js` | Self-contained MOA company directory data |
| `styles.css` | Layout, responsive rules, component styling, and reduced-motion behavior |
| `theme.css` | Light/dark surfaces, accent tokens, and theme-specific refinements |
| `vite.config.ts` | Local development server configuration (`localhost:3000`) |
| `vercel.json` | SPA rewrite for Vercel deployments |

## Workspace and sync

Guest workspaces are saved in browser `localStorage` under `interngrid.website.v2`. The app creates an empty profile and empty activity lists; setup asks for four profile details, then offers MOA company selection or **Choose later**. Schedule, required hours, appearance, and account options can be changed later in Settings.

When signed in, the full workspace payload is synchronized to `public.intern_workspaces`, keyed by the authenticated Supabase `user_id`. The table must allow the signed-in user to read and upsert only their own row through Row Level Security. The JSONB `payload` contains the profile, custom companies, shifts, accomplishments, notifications, reached OJT milestones, and deletion markers. Avatar images are resized to small WebP data URLs and stored in the profile payload; they are also saved locally for guest use.

The accent palettes are defined in `src/models.ts`. `src/main.ts` derives matching secondary accent, surface, and border tokens when the user changes palette or theme. Theme mode, accent, time format, and break presets are part of the same workspace payload.

| Theme | Primary accent | Complementary accent |
| --- | --- | --- |
| Emerald | `#087f73` | `#d18b53` |
| Cobalt | `#2457c5` | `#d89c3f` |
| Amber | `#e18a17` | `#345b9e` |
| Violet | `#7446b8` | `#38a98c` |
| Rose | `#ce4568` | `#488c95` |
| Cerulean | `#277aab` | `#d98668` |

## Main workflows

- **Onboarding:** four profile questions, followed by MOA company selection or **Choose later**.
- **Dashboard:** progress toward the OJT goal, clock in/out after adding a placement, quick accomplishment logging, weekly activity, and current placement. The live timer shows elapsed time; the selected break is deducted from credited shift hours.
- **Shift confirmations:** clock in/out requires a Yes/No confirmation. Completing a shift records the credited and remaining hours, and milestone celebrations are saved in the notification bell.
- **My history:** review and edit saved shifts and accomplishments.
- **Companies:** search the bundled MOA directory, bookmark partners, add custom companies, and select the active placement.
- **Reports & DTR:** filter a date range and download PDF/CSV or print the report.
- **Settings:** profile and optional avatar photo, OJT details, schedule and time format, themes/accent, opt-in browser reminders at the scheduled daily net-hour target, sync status, and data controls.

## Notes

- The settings avatar is intentionally not part of the initial four-question setup.
- Profile photos must be JPG, PNG, or WebP, up to 10 MB before compression. They are resized in the browser before storage.
- The PDF and CSV exports are generated in the browser; no separate server is needed.
- Check `.env.example` for required variable names and `package.json` for the installed tools and commands.
