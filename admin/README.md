# Pili Beach Resort administration

Open `/admin/` to review inquiries, reply to guests, add private notes, change their status, publish offers, edit the website notice, pause new inquiries, and review recent staff activity. Guests use `/#inquire`. Resend emails a staff inbox when a guest submits the form. The notification's Reply-To is the guest's address. A notification that fails can be retried from the inquiry; the guest's message is already saved in Supabase.

## Connect Supabase

Use a Supabase project for this site. From the `admin` directory, link the project and apply the migrations. If you originally installed through the Supabase SQL Editor, run only the new files from `admin/supabase/migrations` in filename order.

```sh
npx supabase link --project-ref YOUR_PROJECT_REF
npx supabase db push
```

In the hosted project's Auth settings, turn off new user sign-ups and anonymous sign-ins, enable email/password access and TOTP enrollment/verification, and set Site URL to the public site origin. Use a 12-character minimum password and a 900-second access-token lifetime to match the local configuration.

For each staff member, create an individual confirmed account in **Authentication → Users** with a strong password, then grant access in the SQL Editor with their Auth user ID.

```sql
insert into pili_admin.staff (user_id) values ('replace-with-auth-user-uuid');
```

On first sign-in, staff enter the setup key in an authenticator app. To revoke a staff member's access immediately, set their `pili_admin.staff.enabled` value to `false` and revoke any existing rows in `pili_admin.sessions` for that user before re-enabling the account later.

If you need to reset a staff password, run this from the repository root with the staff member's Auth User UID. The terminal prompts for the new password without showing it.

```sh
node admin/server/reset-password.cjs YOUR_SUPABASE_USER_UID
```

The migration includes the current Habagat and Christmas campaigns. Offer dates are inclusive in Philippine time. When published offers overlap for a room, its nightly rate uses the active offer with the latest start date.

## Configure Vercel and email

Add the following values under the Vercel project's **Settings → Environment Variables** and redeploy from the repository root. Resend handles inquiry notifications. If its test sender rejects the staff recipient, the connected Gmail account can send the alert. Apply `20261227000200_admin_gmail_notifications.sql` to enable this fallback.

| Variable | Value |
|---|---|
| `SUPABASE_URL` | Project API URL |
| `SUPABASE_PUBLISHABLE_KEY` | Publishable key. Use the anon key with older local Supabase versions. |
| `SUPABASE_SECRET_KEY` | Backend secret key. Use the service role key with older local Supabase versions. |
| `PILI_SITE_ORIGIN` | Exact served origin, such as `https://your-resort.example`, with no path or trailing slash. Configure each Vercel environment separately. |
| `PILI_RATE_LIMIT_SECRET` | An independently generated, random secret of at least 32 characters |
| `RESEND_API_KEY` | Resend sending key |
| `RESEND_FROM` | Sender on the verified domain, such as `Pili Beach Resort <inquiries@your-domain.example>` |
| `PILI_INQUIRY_EMAIL` | Staff mailbox that should receive incoming inquiry notifications |
| `PILI_REPLY_DOMAIN` | Receiving domain for guest follow-ups, such as your Resend-managed `<id>.resend.app` subdomain |
| `RESEND_WEBHOOK_SECRET` | Signing secret from the Resend receiving webhook |
| `PILI_REPLY_TRANSPORT` | `gmail_oauth` for Google-approved Gmail API replies, `gmail` for Gmail SMTP, or `resend` for a verified sending domain |
| `GMAIL_SMTP_USER` | Full email address of the Gmail account sending staff replies |
| `GMAIL_SMTP_APP_PASSWORD` | Google app password for that Gmail account |
| `GMAIL_OAUTH_SENDER` | Gmail account to connect. Its address must match the approved staff account that connects it. |
| `GOOGLE_OAUTH_CLIENT_ID` | Web application OAuth client ID from Google Cloud |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Web application OAuth client secret from Google Cloud |
| `GOOGLE_OAUTH_REDIRECT_URI` | Exact registered callback for this origin, such as `http://localhost:3000/api/gmail/oauth/callback` |
| `PILI_GOOGLE_TOKEN_SECRET` | Random 32-byte base64url key used to encrypt Google connection credentials |

The public and staff frontend use plain HTML, CSS, and JavaScript. The Vercel functions call Supabase, Resend, and Google from the server. Keep the Supabase secret, Resend key, rate-limit secret, OAuth client secret, and token encryption key in server-side variables.

## Reply to guest inquiries

Open an inquiry and use **Send reply**. The reply goes to the address the guest submitted. The conversation keeps each reply and its send status. **Retry sending** reuses the same Resend idempotency key within the retry window. An unconfirmed Gmail attempt stays in the thread so staff can check Gmail Sent before sending again.

For local tests with `onboarding@resend.dev`, use **Send test copy** to email a draft or a saved unconfirmed reply to `PILI_INQUIRY_EMAIL`. Set that variable to the email address on your Resend account. Test copies do not change the guest address or the send status in the conversation. Use a verified sending domain for live guest replies.

To bring guest follow-ups into the conversation, enable receiving in Resend and set `PILI_REPLY_DOMAIN` to the domain it provides. Register a webhook for **email.received** at `https://your-site.example/api/pili?action=receiveReply`, then set `RESEND_WEBHOOK_SECRET` to its signing secret. Use a Resend API key with permission to retrieve received emails. The endpoint needs to be publicly reachable for Resend to call it.

With receiving configured, the Reply-To address on each new outgoing reply identifies the inquiry. The incoming email is added when it comes from the guest's original address. The thread shows text, including converted HTML-only messages. Until receiving is configured, Gmail replies go back to the Gmail account, and Resend replies go back to `PILI_INQUIRY_EMAIL`.

### Connect Gmail with Google OAuth

1. Apply `20261226000400_admin_gmail_replies.sql` and `20261227000100_admin_gmail_oauth.sql` to the connected Supabase project, in order.
2. Set `PILI_REPLY_TRANSPORT=gmail_oauth` and fill in the five Google settings from the environment table. If creating a new encryption key, generate it with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`. Save it in the server environment. Deployments that share the same Supabase project, OAuth client, and sending account need the same encryption key.
3. Enable the Gmail API in Google Cloud, add the `https://www.googleapis.com/auth/gmail.send` scope, and add the Gmail owner as a test user if the Google app is in Testing. Add the exact local and deployed callbacks to the web application OAuth client.
4. Restart the local preview or redeploy on Vercel. Sign in to the admin with the Gmail owner's staff account and go to **Website settings → Gmail for inquiry replies → Connect Gmail**. Choose the designated Google account and approve the Gmail sending permission.
5. Submit a test inquiry using an address you control. Open it in the admin, compose a reply, and select **Send reply**. Check the recipient inbox, Gmail Sent, and inquiry history. Reconnect Gmail if Google expires or revokes the authorization. Testing projects generally expire Gmail refresh tokens after seven days.

The Gmail API handles outgoing replies. The encrypted refresh token is stored in the private Supabase schema. For Vercel, set `PILI_SITE_ORIGIN` to the stable HTTPS origin that staff use. Set `GOOGLE_OAUTH_REDIRECT_URI` to that origin followed by `/api/gmail/oauth/callback` and add the same URL to the Google client's **Authorized redirect URIs**. Copy the remaining Gmail OAuth variables into Vercel and redeploy.

### Send through Gmail with an app password

1. Apply `20261226000400_admin_gmail_replies.sql` to the connected Supabase project.
2. Enable [2-Step Verification](https://myaccount.google.com/signinoptions/two-step-verification) on the Gmail account and generate a [Google app password](https://myaccount.google.com/apppasswords).
3. Put the three Gmail settings from the environment table into your ignored `admin/.env` for local use, or into the Vercel environment settings for a hosted deployment. Set `PILI_REPLY_TRANSPORT=gmail` and keep the app password private.
4. Restart the local preview or redeploy on Vercel. Open the inquiry. To reuse a saved Resend attempt that was rejected, select **Use as draft**, review the reply, then select **Send reply**.

Staff replies use the Gmail account as the sender. Inquiry notifications continue to use the Resend settings.

## Preview locally

Copy `admin/.env.example` to `admin/.env` and fill in the values. You can use a linked development project or start local Supabase with `npx supabase start` from `admin`, which requires Docker. Run these from the repository root with Node 22 or later.

```sh
npm ci
node --watch --env-file=admin/.env admin/server/dev.cjs
```

Open `http://localhost:3000/admin/` and `http://localhost:3000/#inquire`. A static-only deployment retains the existing offers and contact links until the API is configured.

## Security behavior

- Each staff account can have up to two active **admin** sessions. The database rejects a third, including concurrent requests competing for the last slot. The 15-minute sign-out period starts after three minutes without staff input, so a session ends after 18 consecutive idle minutes. Activity resets that window. Sign in again after updating so the browser has the new refresh cookie.
- Staff requests require an allowlisted account, a valid Supabase Auth session, TOTP assurance, and an active admin slot. The server refreshes Supabase credentials as needed without extending the idle window. Admin cookies are HttpOnly, Secure in production, and SameSite Strict. Same-origin checks protect state-changing requests.
- Application tables are private and have RLS enabled. The API exposes named operations with typed arguments and bound values. Published content is plain text, and photo and booking links are selected from known options. Validation errors do not return raw database messages.
- The gateway limits password, MFA, and inquiry submission traffic. Store inquiry records according to the resort's retention policy and use a staff mailbox with appropriate access controls.
