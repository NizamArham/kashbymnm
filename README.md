# M&M Clothing — Internal Management System

A local, free, single-computer system for stock, sales, POS, customers,
purchasing, and courier management. No hosting, no monthly cost — the
whole database is one file (SQLite) that lives on your machine.

## What's in here right now

- `server/` — a complete Node.js + TypeScript + Express backend: full
  SQLite database schema, working API routes for every module, and a
  full login/role system (admin vs staff, enforced on the backend).
- `client/` — a complete React + TypeScript frontend (Vite): login
  screen, admin dashboard, POS with In-Store/Online toggle, inventory,
  products, customers, sale history, returns, suppliers, purchases,
  deliveries/courier, cash book, and profile/account management —
  each screen showing only what that user's role is allowed to see.
- `SCHEMA_DESIGN.md` — the human-readable design doc explaining every
  table and why it's structured the way it is.
- `API_REFERENCE.md` — every API endpoint, what it does, roles allowed,
  and example request bodies.

## Prerequisites

You need **Node.js** installed (version 18 or higher). Check with:

```
node --version
```

If you don't have it, download the LTS version from https://nodejs.org.

## Installing it for a shop (Mac)

An installable release does the whole job — one double-click installs it, sets it to start by itself, and prints the first sign-in. See
**[docs/INSTALL-MAC.md](docs/INSTALL-MAC.md)** (that guide is also packed inside every release as "READ ME FIRST"). To build a release:
`deploy/make-release.sh` — see **[deploy/README.md](deploy/README.md)**.

## Running it for development

```
cd server
npm install
npm run cli -- setup          # makes the database and the first login (shows a temporary password; you choose your own at first sign-in)
npm run dev                   # the API, on http://localhost:4000
```

In a **second terminal**:

```
cd client
npm install
npm run dev                   # the app, on http://localhost:5173
```

Open **http://localhost:5173** and sign in with the login `setup` made. Make everyone else's logins under Directory → Staff.
The server needs Node.js 20 or newer.

## Backing up your data

Your entire business database is the single file:

```
server/data/mm-clothing.db
```

A safety copy is saved automatically every day (to iCloud Drive on a Mac that has it, or a folder you choose with BACKUP_DIR), and
Settings can email one. To make one by hand, copy that file somewhere safe — ideally after stopping the server.

## Try it out

With `npm run dev` running, `http://localhost:4000/api/health` should answer `{"status":"ok",...}`.

Everything else needs a login: `POST /api/auth/login` with a username and password, then send the returned token as
`Authorization: Bearer <token>` on every other request. See `API_REFERENCE.md` for the full picture, including which modules are
admin-only and which are open to staff too.

## What's next

1. ✅ Database schema
2. ✅ Backend API for all modules, with login and role-based access
3. ✅ React frontend — admin and staff experiences
4. A static public catalog site (separate, deployed free on Netlify)
   pulling from the same product data — this is the next piece.

This is being built incrementally — check back with Claude for the next
piece whenever you're ready to continue.
