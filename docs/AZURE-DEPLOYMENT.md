# Azure deployment checklist (proposed, not executed)

Use the Azure Portal (https://portal.azure.com/) and verify the subscription is Azure for Students or another eligible offer. Microsoft advertises $100 in student credit and eligible free service amounts, but disks, public IPv4, monitoring, egress, storage and other usage can incur charges. Check your pricing estimate, set a budget alert, and do not remove spending protection. Use Southeast Asia if permitted by your subscription; otherwise use an eligible region such as East US. Document actual resource names and region.

## 1. Resources

- Resource group `rg-school-announcements`.
- VNet `vnet-school` (10.0.0.0/16), subnet `snet-web` (10.0.1.0/24), NSG `nsg-school` associated with the VM NIC or subnet.
- NSG inbound: TCP 80 and 443 from Internet; TCP 22 only from the deployer's current public IP /32. Do not open 3000 or SQL 1433 to the Internet. Review effective rules.
- Linux Ubuntu 24.04 LTS VM `vm-classboard`, B1s if available/eligible; SSH key authentication, public IPv4 and DNS label. Enable system-assigned managed identity under Identity.
- Storage account (globally unique name), Standard LRS StorageV2, secure transfer required, minimum TLS 1.2, anonymous blob access disabled, and a private `attachments` container. Assign the VM identity Storage Blob Data Contributor scoped to the attachment container and allow time for role propagation. `DefaultAzureCredential` can use the VM identity without a storage key. For a VM and storage account in the same region, restrict access to selected networks with a `Microsoft.Storage` service endpoint on `snet-web` and a storage firewall rule allowing that subnet. Verify upload and download from ClassBoard and plan how administrators will access Blob data from an allowed network. [Container-scoped roles](https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access), [Storage network access](https://learn.microsoft.com/en-us/azure/storage/common/storage-network-security)
- Azure SQL logical server with a unique name and database `sqldb-announcements`. Choose the free offer if eligible and select pause until next month when the free limit is exhausted. Confirm eligibility and expect the application to be unavailable while the database is paused at its limit. Verify TDE and backups. Use selected networks with the VM's actual static outbound public IPv4 and, temporarily, the deployer's current IP for Query Editor. Keep **Allow Azure services and resources to access this server** off and remove the temporary client rule after schema setup. Verify outbound access from the VM for the selected SQL connection policy. [Azure SQL free tier](https://learn.microsoft.com/en-us/azure/azure-sql/database/free-tier?view=azuresql), [Firewall rules](https://learn.microsoft.com/en-us/azure/azure-sql/database/firewall-configure?view=azuresql), [SQL connectivity and port requirements](https://learn.microsoft.com/en-us/azure/azure-sql/database/connectivity-architecture?view=azuresql)
- Enable MFA for Azure portal accounts where permissions allow; assign least-privilege Azure roles. Set up Azure Monitor metrics and cost alerts if permitted; verify and capture evidence. Key Vault is recommended for secrets but is not required by this application's current configuration; use a restricted server environment file if not implemented and document that difference.

## 2. Initialize SQL

For a v1 database, stop the application, confirm you can restore a backup, and rehearse the migration on a restored copy. Keep the existing private attachment container and its blob keys. Do not import local demo credentials into Azure.

In the target database's Query Editor, run the project's `schema.sql` as a database administrator. It supports a fresh database and upgrades the v1 tables in a transaction. On upgrade it copies existing administrator usernames and password hashes, leaves the old Admins table in place, and preserves announcement IDs, state, content, and attachment metadata. Existing published announcements use their original creation time as the display publication date.

Create or reuse the restricted contained application user, then apply the grants in the schema footer separately. The runtime user needs SELECT, INSERT and UPDATE on Users, SELECT, INSERT, UPDATE and DELETE on Announcements, and SELECT and INSERT on ActivityLogs. After verifying an upgraded administrator sign-in, revoke the runtime user's old Admins grants. Keep database administration credentials separate from the application's runtime credentials.

After an upgrade, confirm row counts, verify migrated administrator sign-in, and download a preserved attachment through ClassBoard. If you have to roll back after serving v2 traffic, restore from the pre-upgrade backup and reconcile any new database rows and uploaded blobs before reopening the application.

## 3. Configure VM and application

SSH from your permitted IP. Install a current Node.js LTS release, version 22.9.0 or later, and verify `node -v`. Install Nginx and Certbot using your distribution's supported installation procedure. Install PM2 with `npm install -g pm2` (may require sudo depending on your Node installation). Upload the source using a private Git repo or SCP, excluding local `.data` and `.env`. Generate and review `package-lock.json` on an internet-connected development machine before preparing the deployment copy. [Node.js CLI version history](https://nodejs.org/download/release/v22.21.0/docs/api/cli.html#--env-file-if-existsconfig)

From the application directory:

```bash
npm ci --omit=dev
cp .env.example .env
chmod 600 .env
nano .env
```

Replace the environment file contents with the following settings. Keep credentials private. Set `PUBLIC_ORIGIN` to the browser's HTTPS origin and replace `YOUR-SCHOOL-DOMAIN` with the actual domain. The domain setting checks submitted addresses. Confirm whether the school requires mailbox verification or enrollment approval before opening registration.

```dotenv
APP_MODE=azure
HOST=127.0.0.1
PORT=3000
PUBLIC_ORIGIN=https://YOUR-DNS-HOSTNAME
AZURE_SQL_SERVER=YOUR-SQL-SERVER.database.windows.net
AZURE_SQL_DATABASE=sqldb-announcements
AZURE_SQL_USER=classboard_app
AZURE_SQL_PASSWORD=YOUR-RESTRICTED-DB-PASSWORD
AZURE_STORAGE_ACCOUNT=YOUR-STORAGE-ACCOUNT
AZURE_STORAGE_CONTAINER=attachments
SCHOOL_EMAIL_DOMAIN=YOUR-SCHOOL-DOMAIN
```

Use dotenv-compatible quoting if your password contains spaces or #. Do not paste secrets into chat, public repos or report screenshots. If managed identity is unavailable, a restricted credential fallback is supported via `AZURE_STORAGE_CONNECTION_STRING`, but an account-level connection string is broader privilege and should be avoided when possible.

```bash
npm run init-admin -- admin
pm2 start server.js --name classboard --node-args="--env-file=.env"
pm2 save
pm2 startup
```

Run the startup command PM2 prints as instructed, then run `pm2 save` again. Keep one process because sessions and rate limits are in memory. Save the generated application admin password privately. For an upgraded installation, use the migrated administrator instead of running init-admin for an existing username.

## 4. Nginx and HTTPS

Copy `deploy/nginx.conf` to `/etc/nginx/sites-available/classboard`, replacing `classboard.example.com` with the Azure DNS name. Enable it using a symlink in `sites-enabled`; disable the default site if no other app depends on it. Run `sudo nginx -t` and `sudo systemctl reload nginx`. Ensure the DNS name resolves to the VM IP. Obtain a TLS certificate with Certbot's Nginx plugin (for example `sudo certbot --nginx -d YOUR-DNS-HOSTNAME`) and choose HTTP-to-HTTPS redirect. Check the resulting configuration and renewal. Do not accept or send credentials over HTTP. Keep port 3000 bound only to loopback. If the DNS/certificate cannot be obtained, do not claim HTTPS is configured or publish the admin login over HTTP.

## 5. Verify and capture screenshots

1. Resource group overview (all actual resources).
2. VM running, size, region and DNS name; VNet/subnet and effective NSG inbound rules.
3. SQL database overview, firewall rule, TDE and backup settings. Query `SELECT id,title,category,status,created_at FROM dbo.Announcements;` after publishing; never display password hashes.
4. Storage account settings, private container and a sample uploaded object; identity role assignment. Never display access keys or connection strings.
5. Verify the HTTPS landing page and all role dashboards. Register a student using an approved test address, provision a teacher, complete the forced password change, and check role redirects and ownership restrictions. Publish an announcement with a harmless file, verify the SQL row and blob, then check authorized viewing and downloading. Confirm signed-out and archived attachment requests cannot expose content. Deactivate a test account and confirm its existing session is revoked. Check the activity log and restart to verify persistence. `/health` reports the process and mode only.
6. Azure Monitor metrics / alerts and budget, MFA/RBAC evidence as permitted. Avoid exposing personal information.
7. Reboot VM only when ready; verify PM2 recovery, HTTPS and persisted data. Admin sessions will expire after restart.

If an upload or cleanup fails, use the affected blob key in the application log to look up `dbo.Announcements.attachment_key`. An interrupted SQL response can leave a committed announcement pointing at the uploaded blob. Remove the blob only after confirming that no row references it and no save is still in progress.

## 6. Submission and cost control

Complete the guide's 10 paper sections, including three-provider comparison (Azure, GCP, OVHcloud or Tencent Cloud), security assessment, incident response and references. Draw the two architecture diagrams manually in Visual Studio Community Edition as required by the provided guide. Export them and retain editable files; the starter deliberately does not generate the submission diagrams. Use actual screenshots and mark unverified controls honestly. Azure free allowances are eligibility- and usage-dependent; check Azure Cost Management. Deallocate the VM when not needed (disk and public IP may still be billed). Delete resources only after grading and after saving required evidence/backups, with group approval.

## Official reference links

- https://azure.microsoft.com/en-us/free/students/
- https://learn.microsoft.com/en-us/azure/azure-sql/database/free-tier?view=azuresql
- https://learn.microsoft.com/en-us/azure/architecture/reference-architectures/n-tier/linux-vm
- https://learn.microsoft.com/en-us/azure/virtual-machines/network-overview
- https://learn.microsoft.com/en-us/azure/storage/common/storage-network-security
