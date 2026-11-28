# etc. Tap to Pay

A phone app that turns an iPhone or Android phone into a card reader using Stripe Terminal's Tap to Pay. The client taps a credit card or an Interac debit card (or a phone wallet). The CRM then marks the invoice paid and emails the receipt.

The CRM handles all the money logic (`../crm/src/server/ops/tap.ts`, `../crm/src/app/api/tap/*`). This app signs in, lists open invoices, and runs the payment.

## How it works

1. **Connect the phone (once):** on the phone, sign in to the CRM, open **Settings › Tap to Pay**, and tap **Connect this phone**. That makes a one-time link (`etcpay://pair?t=…`, owners only, 20 minutes) that opens the app. The app trades it for a session of its own, which stays valid while the app is used at least once every 30 days.
2. **Take a payment:** search for a client or `#invoice`, pick the invoice, tap **Charge $X**, and hold the client's card to the top of the phone. The whole balance is charged.
3. **Recording it:** the app tells the CRM right away (`/api/tap/settle`). The Stripe webhook (`payment_intent.succeeded`) records it too, in case the phone lost signal. Either way it is recorded once.

The app only talks to the CRM it was built for (`EXPO_PUBLIC_CRM_URL`, default `https://app.etccrew.ca`). A link can't point it at another server.

## One-time setup

1. **Stripe Terminal location:** in the Stripe dashboard (the same account the CRM uses), go to Terminal › Locations and add one with the business address. Set `STRIPE_TERMINAL_LOCATION=tml_…` on the CRM. Make sure the webhook endpoint is subscribed to `payment_intent.succeeded`.
2. **Apple (iPhone):** ask Apple for the Tap to Pay on iPhone entitlement at developer.apple.com/tap-to-pay, for bundle id `ca.etccrew.tap`. Release builds can't be signed until it's granted, and Apple reviews the app against its Tap to Pay guidelines. You need an iPhone XS or newer.
3. **Android:** you need an NFC phone running Android 11 or newer, with no root and no developer options turned on. Release builds only: Stripe refuses Tap to Pay in a debuggable build.

## Build and run

Tap to Pay needs a development build, so Expo Go won't work.

```bash
npm install
```

Test against a local CRM with Stripe **test** keys and a simulated reader. No real card is needed. On an iPhone the build still has to be signed with a provisioning profile that includes the Tap to Pay entitlement (`app.json` asks for it in every iOS build), so Apple must have granted it first. The iOS Simulator and Android need nothing extra:

```bash
EXPO_PUBLIC_CRM_URL=http://<your-mac's-LAN-IP>:3000 EXPO_PUBLIC_TAP_SIMULATED=1 npx expo run:ios --device
```

For the real thing, build with EAS and install it in one of two ways:

- **TestFlight / Play internal testing (recommended):** `npx eas-cli build -p ios --profile production --auto-submit` uploads it to App Store Connect. Add yourself as a tester in TestFlight and install from the TestFlight app. On Android, `npx eas-cli build -p android --profile production` and `npx eas-cli submit -p android` put it on a Play internal testing track.
- **Straight to a registered phone:** add an `"internal": { "distribution": "internal" }` profile to `eas.json` and register the iPhone with `npx eas-cli device:create`. Then `npx eas-cli build -p ios --profile internal` gives a link that installs it. An Android `internal` build gives an `.apk` to open on the phone.

Production builds can't be installed directly from the build page. They only go through the stores.

## Good to know

- **Interac refunds** have to be done in person: the client taps their card again. Stripe won't refund an Interac payment from the dashboard or the CRM's Refund button. Credit card refunds work as usual.
- The whole balance is charged. Tips and partial payments aren't offered here yet; use the invoice page for those.
- `ios/` and `android/` are generated (`npx expo prebuild`) and not committed.
