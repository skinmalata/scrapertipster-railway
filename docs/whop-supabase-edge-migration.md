# Whop payment handling on Supabase Edge Functions

The `whop-payments` function handles paywall signup checkout, authenticated Pro checkout, membership portal links, Whop payment and membership events, and the paid signup return/sign-in link. The rest of the Express API stays on Render.

## Deploy

From the repository root, link Supabase and deploy the function:

```powershell
supabase login
supabase link --project-ref xogkqpjtxfemcxzsuwke
supabase functions deploy whop-payments
```

The function disables gateway JWT verification because Whop webhook requests do not carry a Supabase user token. Browser requests use the public anon key; the function verifies the buyer's Supabase token itself for authenticated upgrades.

## Set function secrets

Add these in Supabase Dashboard → Edge Functions → Secrets (or set them with `supabase secrets set`):

- `WHOP_API_KEY`
- `WHOP_COMPANY_ID`
- `WHOP_WEBHOOK_SECRET`
- `WHOP_PRODUCT_MONTHLY` (optional; defaults to the existing monthly product)
- `WHOP_PRODUCT_YEARLY` (optional; defaults to the existing yearly product)
- `RESEND_API_KEY` (optional; without it, Supabase Auth sends the welcome sign-in email)
- `WELCOME_EMAIL_FROM` (optional)
- `ADMIN_NOTIFICATION_FROM` (optional fallback sender)

Supabase supplies the project URL, anon key, and service role key to Edge Functions. Never put the service role key in site JavaScript.

## Update Whop

Set the production webhook URL to:

```text
https://xogkqpjtxfemcxzsuwke.supabase.co/functions/v1/whop-payments?action=webhook
```

Subscribe to `payment.succeeded`, `membership.activated`, `membership.deactivated`, and `refund.created`. Keep the live Whop API key and live webhook secret paired with the live Whop webhook.

The successful signup redirect is generated per checkout by the function and includes its registration token:

```text
https://xogkqpjtxfemcxzsuwke.supabase.co/functions/v1/whop-payments?action=welcome&token=<registration-token>
```

Do not replace that per-checkout URL with a static callback in Whop. Add `https://winfulltime.com/account.html` to Supabase Auth's allowed redirect URLs so the one-time sign-in link can return to the account page.

## Rollout

Deploy the Edge Function before publishing the updated site bundle. Then update the Whop webhook URL and run a live-compatible test purchase in Whop's test mode. Confirm the webhook delivery is successful, a `payments` and `subscriptions` row are written, `profiles.vip_status` becomes `vip`, the buyer receives an email, and the return flow opens `/account.html` signed in. Keep the existing Render webhook route available during rollout so older pending checkouts can still finish.

PayPal and NOWPayments remain on their existing Render endpoints; this migration moves Whop only.
