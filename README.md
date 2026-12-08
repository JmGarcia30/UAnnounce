# ClassBoard School Announcement System

ClassBoard is a campus noticeboard with sign-in on the public landing page, a private student announcement feed, and separate workspaces for teachers and administrators.

## Run locally

Install an up-to-date Node.js LTS release, version 22.9.0 or later. Open a terminal in the project directory. The local app uses Node's built-in HTTP server and file storage. [Node.js downloads](https://nodejs.org/)

```sh
npm run setup
npm start
```

The setup command creates fictional announcements and prints an initial administrator password once when no `admin` account exists. Keep that password private. The default URL is `http://localhost:3000`. For port 3100, set `PORT=3100` and `PUBLIC_ORIGIN=http://localhost:3100` in the local environment and visit that address. Use the configured origin when signing in or saving changes.

Sign in with a school email address or an administrator username. Students use **Register as a student** and select 1st through 4th year. An administrator opens **Teachers**, creates a teacher account, and copies the temporary password before closing the dialog. If the password is lost, use **Reset password** beside the teacher and type a temporary password or leave the field empty to generate one. Share it privately. The teacher signs in with it and chooses a new password before entering the dashboard. Set `SCHOOL_EMAIL_DOMAIN` to restrict student and teacher email addresses to a single school domain.

## Roles

| Role | Access |
| --- | --- |
| Student | Latest published announcements, emergency notices first, search, filters, attachment previews and downloads, profile and password |
| Teacher | Statistics for their own posts, create and manage their own drafts, published posts and archived posts, attachments, profile and password |
| Administrator | Statistics across the school, student and teacher management, teacher provisioning, account activation and deactivation, all announcements, official announcements, and paginated activity logs |

Users can sign out from any workspace. Changing a password or deactivating an account revokes its existing sessions. ClassBoard accepts PDF, PNG and JPEG files up to 10 MB and checks their signatures. Email domain checking validates the address format and domain. It does not confirm mailbox ownership. Files are screened by type and signature, with no malware scanner.

## Database migration

- **Local** — Stop any existing ClassBoard process before launching this version. The first v2 startup detects `.data/db.json` from v1, makes a one-time `.data/db.v1.backup.json`, and atomically replaces the active database. Existing administrators keep their password hashes. Announcements retain IDs, timestamps, content, status, and attachment references. Existing records without an author display **ClassBoard**. Existing published records use their creation timestamp as the initial publication date. Both JSON files contain sensitive account data. Keep them and `.data/attachments/` private.
- **Azure SQL** — The transactional `schema.sql` supports a fresh installation and the v1 schema. It creates `Users` with role-specific profile fields, account status and unique keys, adds announcement author and publication fields, and creates `ActivityLogs`. It copies legacy administrator accounts on the first upgrade and leaves the original tables and Blob objects in place. Back up the database and rehearse the migration before applying it to a live database. [Azure deployment guide](docs/AZURE-DEPLOYMENT.md)

Use one application process in either mode. Sessions and rate limiting are stored in memory. Session cookies expire after eight hours and become HTTPS-only in Azure mode. Direct blob URLs are private. ClassBoard checks the user's role and the announcement's status or ownership when serving an attachment.

## Tests

- `npm test` runs the migration, API, security, and persistence suite without npm dependencies.
- `npm run test:browser` runs the Playwright Chromium suite for all three roles on desktop and mobile emulation. Install Playwright and its Chromium browser first. If Playwright is installed outside the checkout, point `CLASSBOARD_PLAYWRIGHT_MODULE` at its package directory. The suite seeds disposable data and exercises sign-in, student registration, teacher onboarding, announcements, dialogs, attachments, profile and password updates, account controls, and activity logs.

Use `npm install` on an internet-connected machine to produce and review the production lockfile before preparing an Azure deployment. Run `npm ci --omit=dev` from that lockfile, then follow the Azure guide for an approved smoke test.
