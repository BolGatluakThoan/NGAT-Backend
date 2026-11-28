
# NGAT Master Guide API

Express and PostgreSQL API foundation for the NGAT student application.

## Setup

1. Install Node.js LTS and PostgreSQL.
2. From this directory, run `npm install`.
3. Copy `.env.example` to `.env` and set `DATABASE_URL` for a local PostgreSQL database. Set the Cloudinary credentials too if you will upload media.
4. Create the database named in `DATABASE_URL`.
5. Run `npm run db:migrate`.
6. Run `npm run dev`.

The API listens on port `4000` by default. `GET /api/v1/health` checks PostgreSQL connectivity; `GET /api/v1/config` returns the public configuration stored in the database. Administrators manage public configuration, including branding, contacts, and About page content, through the authenticated administration panels.
The **Admin → Branding** panel manages both the sign-in welcome and the logged-in home-page greeting, including an optional background image uploaded to the API or provided as an HTTP(S) URL.
The **Admin → Contact details and page links** panel can enable guest access to published courses. When enabled, anonymous visitors can read published lessons and course images; assessment questions, student activity, profile assets, payment routes, and administration remain protected. Guest lessons are read-only, and the guest home page keeps a sign-in link.
The same panel configures an optional Telegram AI support bot. To enable it:

1. Create a Telegram bot with [BotFather](https://t.me/BotFather), then set the bot token as the server's `TELEGRAM_BOT_TOKEN` secret. Do not put the token in app settings or client code.
2. Set `TELEGRAM_WEBHOOK_SECRET` to a private, random value of at least 16 characters using only letters, numbers, `_`, or `-`.
3. Configure `NEON_AI_GATEWAY_BASE_URL` and `NEON_AI_GATEWAY_TOKEN` for a Neon AI Gateway branch with available credits. Optionally set `TELEGRAM_AGENT_MODEL` (defaults to `claude-haiku-4-5`).
4. Deploy the server and run the database migrations (`npm run db:migrate`).
5. Register `https://YOUR_API_HOST/api/v1/telegram/webhook` as the bot webhook with Telegram's `setWebhook` API, passing the same secret as `secret_token` and `message` as an allowed update.
6. In **Admin → Contact details and page links → Telegram AI support**, enable the assistant and enter the Telegram bot username. Add the human team's Telegram contact in the contact list for handoff, then save.

On Windows PowerShell, you can register the webhook without placing the bot token directly in the command:

```powershell
$botToken = Read-Host "Telegram bot token"
$webhookSecret = Read-Host "Webhook secret"
$body = @{
  url = "https://YOUR_API_HOST/api/v1/telegram/webhook"
  secret_token = $webhookSecret
  allowed_updates = @("message")
} | ConvertTo-Json -Compress
Invoke-RestMethod -Method Post -Uri "https://api.telegram.org/bot$botToken/setWebhook" -ContentType "application/json" -Body $body
```

The assistant uses published lesson text and optional admin guidance, and can answer general questions when enabled. It cannot guarantee that every answer is correct and hands uncertain NGAT questions to the human Telegram contact. It stores a short context of up to four exchanges per Telegram chat, expiring after 24 hours; `/forget` clears it. Users are informed that AI processes messages and should not send sensitive information. Admin guidance is included in the public app configuration, so do not put secrets or private information there.

Run the React client from `../client` with `npm run dev`. Its Vite development proxy forwards `/api` requests to `http://127.0.0.1:4000`; for a separate production API host, set `VITE_API_BASE_URL` when building the client.

Student auth routes:

- `POST /api/v1/auth/register` requires `displayName`, `password`, `email`, and E.164 `phone`.
- `POST /api/v1/auth/login` accepts `identifier` (email or phone) and `password`.
- `GET /api/v1/auth/me` returns the current account.
- `POST /api/v1/auth/logout` revokes the current session.

Auth uses bcrypt password hashes and opaque, hashed server-side sessions in HttpOnly cookies. Browser requests must send credentials, and production origins must be listed in `CORS_ORIGINS`. For the Capacitor Android app, include `https://localhost` in `CORS_ORIGINS`; production session cookies use `SameSite=None; Secure` for cross-origin credentialed requests. Registration is rate-limited; contact verification, password reset, and account recovery are not implemented yet.

Administrators can manage subjects and lessons through the admin-only `/api/v1/admin` routes and the client’s **Content Admin** page. The role is never accepted from public registration. To grant admin access to a trusted existing account, connect pgAdmin to `ngat_master_guide` and run:

```sql
UPDATE student_accounts
SET role = 'admin'
WHERE lower(email) = lower('your-account-email@example.com')
RETURNING id, email, role;
```

Sign out and back in after changing the role. The admin content API writes an audit event for each create/update/delete. Deleting a parent lesson or subject also permanently deletes its sub-lessons or lessons after an explicit confirmation. Run migrations after pulling changes to create the audit table.

The lesson editor supports regular lessons, practice quizzes, and mock exams. Quiz authors can set instructions, time limit, difficulty, question group/type, passage, dynamic answer choices, the correct choice, explanation, and optional diagram markup. Quiz questions are stored in the lesson `content.quiz` array; `correct` is a zero-based choice index. Students see their selected and correct answers, correctness, and explanations after submission. Scores are calculated in the browser and are not saved.

Admins can add an image link or upload JPEG, PNG, WebP, or GIF images (up to 5 MB) for subjects, lessons/exams, and individual quiz questions. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in the backend environment. Course images and profile avatars are uploaded as authenticated Cloudinary assets and served through the API's existing session and learning-access checks. Branding images use secure Cloudinary delivery URLs. Existing local uploads remain available from the backend's assets directory. Never commit `.env` or expose the API secret in client code.

## Importing the existing course

After migrations are current, import the course pages from the existing static app:

```powershell
npm run db:import-legacy -- "C:\Users\AMU\Documents\app"
```

The importer creates the seven course parts, lesson/sub-lesson hierarchy, and copies referenced image assets into `server/assets/course`. Mock-exam question data and supported practice-question pages are parsed into JSON for the interactive player; source scripts are never executed or copied. It is safe to rerun: quiz data is backfilled only when a lesson has no quiz, and generic practice titles are upgraded to the source page title. Security/licensing files are excluded.

## Manual payments

Run `npm run db:migrate` to create the payment tables and account access fields. Payments are disabled by default; accounts created before this migration remain free. An administrator can configure the amount, access duration, recipient details, and how long payment details stay visible from **Content Admin → Payments**. When payments are enabled, only new registrations require payment. Existing free student accounts keep their access.

Admins can assign the **Payment reviewer** role from **Content Admin → Users**. Reviewers see receipt images in a private review queue and can approve or reject submissions. Approval grants the configured learning-access period. Reviewers should verify the transaction against the receiving Telebirr or bank account, not rely on the uploaded screenshot alone. New receipt images are stored as authenticated Cloudinary assets and downloaded through the API only after checking that the requester is the submitting student, an admin, or a payment reviewer. Older local receipts remain available.

The payment flow uses browser-based OCR for English and Amharic receipt text. A strong reference and full-amount match can enable access immediately, but the receipt remains in the admin/reviewer queue for later verification. If OCR detects a matching reference and an amount below the configured price, access stays locked; the student sees an estimated balance due and staff receive a payment-review alert. OCR estimates can be wrong and cannot establish that funds arrived. Reviewers must verify the receiving account records before approving or rejecting a payment. Receipts remain privately available in the queue.

The notification bell shows new registrations and unread contact messages to admins, and pending receipt reviews to admins and payment reviewers. Registration and contact alerts clear when opened; payment alerts remain until the submission is approved or rejected.

Disabling payments makes pending accounts free, expires unfinished submissions and open detail-reveal sessions, and permits learning access while payments remain disabled. The API checks access for both learning endpoints and course assets; hiding payment screens in the client is not the access-control boundary.

## Current scope

The migrations create app configuration, hierarchical subject/lesson tables, student accounts, sessions, source tracking, admin audit events, and manual-payment records. Admin CRUD endpoints are role-protected. Student content routes expose only published subjects and lessons and require an active session and learning access. Contact verification, account recovery, and saved mock-exam scores are not implemented. Mock-exam scoring is calculated in the browser and is not saved to the account.

Production deployment must use HTTPS, a managed secret store for environment variables, and a database account with only the permissions the API requires. The in-memory auth rate limiter is suitable for a single development instance; production multi-instance deployments need a shared rate-limit store.
