## Managed Onesa sign-in

For the separate-client configuration, set
`PASOFI_ONESA_IOS_CLIENT_ID` and `PASOFI_ONESA_ANDROID_CLIENT_ID` on the
PasoFi identity service and register the exact callback
`com.onesa.pasofi.identity://login/callback` on both. Register the WebView
origins `capacitor://localhost` for iOS and `https://localhost` for Android
for OIDC discovery, token exchange and signing-key requests. Configure the
PasoFi audience and 300-second access tokens, with the client ID in `azp`.
Sync iOS with `VITE_PASOFI_ONESA_ISSUER` set to the same HTTPS issuer
(defaults to `https://auth.onesa.eu/`) and the normal compiled PasoFi origin.

When the configured service advertises the platform registration, the installed
app opens Android Custom Tabs or a non-ephemeral iOS ASWebAuthenticationSession.
The app exchanges the code as a public client with S256, verifies the signed ID
token, nonce and state, then submits its short-lived access token once to
`POST /api/onesa/native-session` through the native customer transport. After
confirming the established customer ID against the private session, it restores
the selected account screen. A replaced or expired transaction requires a fresh
sign-in. The app never persists the provider token. Qualify first sign-in,
reuse of a browser session, OS return, secure storage and an existing purchase
on each provisioned signed build.

## Legacy customer handoff

The customer app opens only its compiled HTTPS PasoFi origin at `/#account` in
the system browser. `PasoFiCustomerApi.openSignIn` accepts a request ID only;
JavaScript cannot supply a destination, cookie, code or authorization header.
Android uses the operating system's `ACTION_VIEW` browser handling and iOS uses
`UIApplication.open`; this is not an embedded identity WebView or a browser-cookie
import. See [Android web intents](https://developer.android.com/guide/components/intents-common#ViewUrl)
and [Apple external URL opening](https://developer.apple.com/documentation/uikit/uiapplication/open(_:options:completionhandler:)).

The app first requires `/api/onesa/availability` to advertise the exact configured
origin and `handoff: true`. Older deployments remain unavailable. The customer signs
in with Onesa in the browser, opens **Accept handoff** in the footer, then selects
**Create a code for the PasoFi app** to issue a two-minute one-use code. The browser’s
return link, `com.onesa.pasofi://account/handoff`,
opens the installed app at the handoff form. This fixed link carries no code, query
or fragment. The customer pastes the code and explicitly confirms ownership.
After redemption the app checks its own session and resumes the chosen account
tab. The link can only select the handoff screen and cannot grant account access.
The existing private native `/api/handoff/redeem` transport accepts the separately
issued host-only session cookie; no cookie or provider token is passed through
JavaScript. The server must validate the source's current Portal grant, expiry and
logout state and bind a separate Portal session to the same customer identity.
Existing app accounts require explicit sign-out before accepting another account.
Opening a browser or accepting a code never grants Wi-Fi access.

Contract tests cover qualified/unqualified availability, the request-ID-only native
browser command, explicit code consent, no browser-fetch fallback or persisted
code, and the exact browser destination policy on Android and Swift. These are
source/contract tests. Actual signed-device browser switching, clipboard behavior,
Keychain/Keystore persistence, process recreation, TLS, revoked-source handoff and
subsequent live revocation require the separate device/paired-service acceptance.

# Pasofi native build previews

The mobile source is `pasofi-frontend/mobile`. The checked-in native projects are `android` and `ios`; the Capacitor application ID is `onesa.pasofi`. There is no separate `pamofi-mobile` source folder.

The `Build PasoFi native previews` workflow compiles fresh web assets, runs the pinned Capacitor 8.6.0 synchronization, then independently builds Android and iOS. Each successful build checks the output on its runner and records its checksum in the job summary. Relevant main-branch pushes and manual runs also upload the binaries, source commit, toolchain version and archive checksums for three days. Run the workflow manually on a review branch when an installable preview is needed. A workflow definition or successful web build alone does not mean a native binary has been built: inspect the native job result and its artifact.

## Private native customer API

The local `PasoFiCustomerApi` plugin connects installed iOS/Android apps to the public Vercel API through a customer-only protocol. It is separate from Stripe's PaymentSheet: a compiled payment UI also needs an authenticated customer, owned order and backend checkout response before it can present a payment. The default CI builds leave the API origin empty and both server native flags remain off.

Build and sync with the same public HTTPS setting, for example `VITE_PAMOFI_API_BASE_URL=https://public.example.invalid npm run mobile:sync`. `capacitor.config.ts` embeds that origin in the native plugin configuration. JavaScript must match the installed origin and protocol1; missing/mismatched configuration never falls back to browser HTTP. No Oracle proxy token or signing secret belongs in this setting. [The connection guide](../../NATIVE_CUSTOMER_CONNECTION.md) specifies server enablement, qualification and rollback.

The bridge exposes `availability`, `request` and `cancel`. Requests accept an exact customer path/method, bounded JSON body, operation idempotency key and response type. The native code fixes the HTTPS origin, Origin header and public protocol marker. It refuses staff/admin/internal routes, duplicate or unexpected query keys, redirects and arbitrary request headers. Only validated JSON or bounded PDF data, HTTP status and retry timing are returned. Set-Cookie, Cookie and the private account-creation retry key never cross the JavaScript bridge.

iOS uses an isolated ephemeral URLSession with shared cookie, cache and credential stores disabled, and persists private state in origin-scoped Keychain data protected by `AfterFirstUnlockThisDeviceOnly`. A phone that locks during a request can still save it. Builds up to 1.0.4 (12) used `WhenUnlockedThisDeviceOnly`; the next read of an existing item changes its protection. A storage fault writes only its step and system number to the device log, and only the phone's own "locked" answer (`errSecInteractionNotAllowed`) tells the customer to unlock it. Android uses an isolated HTTP client with private encrypted state protected by Android Keystore and AtomicFile in its no-backup directory. Neither implementation synchronizes credentials into WebView cookies or Capacitor's shared HTTP/cookie stores. A malformed or unavailable private store fails closed.

Account creation persists a native-generated retry key before sending; a matching GET/session must confirm the customer before that key is cleared. Explicit recovery/handoff and successful logout replace or clear the relevant state. Exact terminal `session_retry_expired`409 clears only the obsolete creation retry and does not start another request. Identity changes fence prior in-flight work and reject new work until completion. A persisted interrupted logout is resumed once by the next session read; another failure retains the pending state for a later deliberate retry.

A validated `GET /api/session`401 retires an existing native credential and its
associated creation state before returning the rejection to JavaScript. Restarting
the app or restoring the server grant cannot revive that credential; a fresh
explicit sign-in or handoff is required. A tokenless, unconfirmed account-creation
retry remains recoverable. Temporary outages, scoped403 responses and rejection
of an unrelated handoff do not erase the current account. Android does not retain
idle customer HTTP connections, avoiding stale sockets without enabling automatic
mutation retries; the extra TLS handshake uses the existing request deadline.

CI runs Java policy/state tests and a pure Foundation Swift policy/state executable before building the actual plugins. Those tests cover route/query/authority-header limits, cookie transition validation, private creation confirmation, terminal retry handling and durable logout semantics. The iOS artifact includes the pure-test result. Device acceptance still must verify OS credential persistence and relaunch, interrupted requests, genuine TLS/redirect handling, no private cookie or retry material in bridge/log output, and customer identity throughout recovery/logout. A simulator build or synthetic bridge response does not establish these properties on a physical device.

## Agent sales and receipt printing

On an iOS or Android build configured for `https://pasofi.mobile.onesa.eu`, open **Staff sign-in** under **Account** or **Help**. It opens `/admin` on that origin in the device browser. Complete the staff sign-in and MFA there. The link carries only the workspace address and the browser maintains the separate staff session.

Use the outlet printer queue from the staff workspace when an Ethernet printer is configured. For manual printing, open the authorized receipt PDF in a viewer with a print action. iPhone and iPad use an available AirPrint-compatible printer. Android requires a print service compatible with the selected printer. [Apple print instructions](https://support.apple.com/en-gb/109349) · [Android Chrome print instructions](https://support.google.com/chrome/answer/1069693?co=GENIE.Platform%3DAndroid)

Agents with a NETUM NT-1809 or NT-1809DD can print a paid 58 mm receipt from the staff page through **Print with PasoFi**. The link opens the installed app, which connects over Bluetooth, sends the receipt and reports it as submitted. iPhone and iPad use the NETUM SDK route in [ios/netum/README.md](ios/netum/README.md). Android uses standard Bluetooth serial ESC/POS, described with its App Link deployment order and bench steps in [android/netum/README.md](android/netum/README.md). `PASOFI_NETUM_PRINT_ENABLED` gates both apps, and `PASOFI_NETUM_ANDROID_PRINT_ENABLED` additionally gates Android.

Qualify the browser switch with the signed iOS and Android builds. At the outlet, print a paid receipt on the configured printer and verify the paper width, legibility, voucher code and QR redemption. Repeat with a duplicate receipt for the same sale and verify the voucher is identical.

## Native Stripe checkout

The local `PasoFiStripe` Capacitor bridge presents Stripe's native PaymentSheet. It supports cards, Apple Pay on eligible iOS devices and Google Pay on eligible Android devices. It does not depend on a React Native runtime or a Capacitor Stripe package with incompatible React peers.

| Native dependency | Exact version | Source pin |
| --- | --- | --- |
| Stripe iOS, `StripePaymentSheet` and `StripePayments` | 26.15.1 | [Official release](https://github.com/stripe/stripe-ios/releases/tag/26.15.1), commit `2f4547639a5aed18d39e4ba44c0ba684dab3161b` |
| Stripe Android | 23.25.2 | [Official release](https://github.com/stripe/stripe-android/releases/tag/v23.25.2), Maven `com.stripe:stripe-android:23.25.2` |
| Google Pay Android API | 20.0.0 | Maven `com.google.android.gms:play-services-wallet:20.0.0`, matching the [pinned Stripe dependency](https://github.com/stripe/stripe-android/blob/v23.25.2/dependencies.gradle) |

The iOS Stripe dependency belongs to the app's Xcode target, so `cap sync ios` does not overwrite it when regenerating `CapApp-SPM`. CI verifies the resolved Stripe version and commit alongside the existing Capacitor and Filesystem pins. The Android plugin is registered before `BridgeActivity.onCreate` builds the bridge, so PaymentSheet's activity-result launcher exists before the activity starts. Android CI runs the bridge input-validation unit tests before building the APK.

The JavaScript API is deliberately small:

```ts
availability({ publishableKey, testMode, merchantCountryCode,
  applePayMerchantId, googlePay }) // -> { applePay: boolean, googlePay: boolean }
present({ publishableKey, testMode, merchantCountryCode,
  applePayMerchantId, googlePay, clientSecret, merchantDisplayName: 'PasoFi' })
  // -> { status: 'completed' | 'cancelled' | 'failed' }
```

Both bridges reject a mismatched test/live key, malformed input and concurrent payment presentations. Stripe collects card details; the bridge returns neither card data nor PaymentIntent objects. The bridge does not log arguments, callbacks or SDK errors. Capacitor `loggingBehavior` is `none`, including debug builds, because Android's framework otherwise logs native-call arguments containing the client secret. Android uses the published release Stripe AAR without enabling SDK logging. iOS CI builds the unsigned simulator app in **Release**, and connected iOS device QA must also use Release: the pinned [Stripe analytics client](https://github.com/stripe/stripe-ios/blob/26.15.1/StripeCore/StripeCore/Source/Analytics/STPAnalyticsClient.swift) prints analytics payloads under `DEBUG`, independently of Capacitor logging. This compiles out debug analytics; it does not promise to suppress every SDK warning. Link and delayed payment methods are disabled in this integration. The backend's verified payment event determines fulfillment: a native `completed` result only starts order-status verification.

Wallet checks fall back to card checkout when the device is unavailable or readiness takes more than five seconds. The iOS PassKit check runs on a background queue: the [pinned Stripe API](https://github.com/stripe/stripe-ios/blob/26.15.1/StripeCore/StripeCore/Source/API%20Bindings/StripeAPI.swift) explicitly warns that a synchronous readiness check can stall. No wallet eligibility result qualifies a merchant account, signed build or real payment by itself.

### iOS export-compliance declaration

PasoFi's `Info.plist` declares `ITSAppUsesNonExemptEncryption` as Boolean `false`.
The 2026-11-29 review traced the native transport and private persistence to
URLSession/Security, sign-in primitives to host WebCrypto, and pinned Stripe
26.15.1 payment/3DS2 primitives to Apple CommonCrypto, Security and CryptoKit.
This is the reviewed operating-system encryption exemption; encryption is
present. The same declaration was verified on processed internal build 1.0.3 (5).
Reassess it when cryptographic implementation or linked dependencies change.

Apple documents the [Info.plist declaration](https://developer.apple.com/documentation/bundleresources/information-property-list/itsappusesnonexemptencryption)
and its [operating-system encryption category](https://developer.apple.com/help/app-store-connect/reference/app-information/export-compliance-documentation-for-encryption).
The release helper checks the actual exported PasoFi IPA for Boolean `false`
before upload. A missing, string-valued or changed answer fails that artifact
check; the helper does not write provider compliance metadata or change API-key
permissions.

### Apple Pay provisioning and return handling

The default build has no Apple merchant identifier and no Apple Pay entitlement. Do not substitute an invented identifier. For an Apple Pay device release, the operator must register their actual Apple Merchant ID, create the Apple Pay payment-processing certificate through Stripe's CSR flow, and provision the app's Apple Pay capability for that same identifier. See [Stripe's Apple Pay setup](https://docs.stripe.com/payments/accept-a-payment?payment-ui=mobile&platform=ios#enable-apple-pay).

Set these Xcode build settings for the signed configuration:

```text
PASOFI_APPLE_PAY_MERCHANT_ID = <actual registered Apple Merchant ID>
PASOFI_APPLE_PAY_ENTITLEMENTS = App/PasoFiStripe.entitlements
```

`CODE_SIGN_ENTITLEMENTS` references the second setting. The entitlement file and Info.plist receive the merchant identifier from the first. Set the backend's Apple merchant identifier to that same value. The bridge only advertises/configures Apple Pay when the backend identifier matches the installed build's identifier and entitlement setting, and PassKit reports availability. Signing/provisioning and Stripe certificate acceptance still require a real-device test.

iOS uses `com.onesa.pasofi://stripe-return`. Both normal scene callbacks and cold-start callbacks are consumed by Stripe before Capacitor forwards URL information to the WebView; the client-secret query is not sent to JavaScript. An app closed by the system during authentication does not trust a return URL as proof of payment. When the account opens again it reads the customer's recent orders from the backend and shows one whose payment is undecided; that order can be checked or cancelled, and no new checkout starts before this read succeeds. The [official iOS PaymentSheet return-URL guide](https://docs.stripe.com/payments/accept-a-payment?payment-ui=mobile&platform=ios#set-up-a-return-url) explains this SDK callback flow.

### Google Pay provisioning and return handling

The Android manifest enables the Google Pay API. The backend explicitly controls whether Google Pay is offered and supplies the merchant's country. The bridge selects Google's test or production environment from the validated key mode. Google Pay production access requires the operator's real application and signing configuration; use the [Google Pay publication guide](https://developers.google.com/pay/api/android/guides/test-and-deploy/publish-your-integration). Test on a supported physical Android device with Google Wallet; an emulator compile does not verify wallet payment behavior. See [Stripe's Google Pay integration](https://docs.stripe.com/payments/accept-a-payment?payment-ui=mobile&platform=android#enable-google-pay).

Android PaymentSheet owns its SCA return activity and manifest filter, `stripesdk://payment_return_url/onesa.pasofi`. It does not expose the iOS `returnURL` configuration. The app retains the [SDK's supported return route](https://github.com/stripe/stripe-android/blob/v23.25.2/payments-core/AndroidManifest.xml), without a competing app filter.

### Acceptance still required for a connected release

Use the exact compiled revision and operator-configured test account on real iOS and Android devices. Verify a card success, decline, SCA challenge and cancellation; eligible/absent wallet behavior; app backgrounding or recreation during authentication; and recovery of the same saved order after an uncertain response. Confirm that entitlement activation occurs only after the backend verifies the payment and that retries cannot double-fulfill an order. Inspect debug device logs to verify that native arguments and payment secrets are absent. Apple Pay and Google Pay must each complete their own device test before being advertised as qualified.

The recorded artifacts below predate this Stripe bridge. Their success does not prove this new native code compiles or that payments work. Consult the payment PR's exact-source Android/iOS results before merging, and retain the separate device, signing and customer-cookie gates.

## Recorded native checkpoints

Both jobs succeeded in [workflow run 41378312413](https://github.com/DruHustle/pamofi/actions/runs/41378312413) for published head `64277e5e6d5442d3d4e335259a8da816f3ce621f`. GitHub compiled merge source `84a44994c025e625aa3c7ba5b40f8ddfa6a54225`, which is recorded with the artifacts. This checkpoint includes the cash-first customer flow and live usage display.

| Output | Artifact | Uploaded archive size | Uploaded archive SHA-256 |
| --- | --- | --- | --- |
| API-unconfigured Android debug APK | [13112510744](https://github.com/DruHustle/pamofi/actions/runs/41378312413/artifacts/13112510744) | 3,958,288 bytes | `2cfd6587d12d2397396b266b861194ad1cee99fcf9e2eb024b3c320601af58e2` |
| Unsigned iOS simulator app | [13112361645](https://github.com/DruHustle/pamofi/actions/runs/41378312413/artifacts/13112361645) | 1,507,604 bytes | `9e2c7a70a001874efd1a678bbe100a61f73ffcfab9ddff6367f7003fe8ef4be0` |

These artifacts expire on **16 November 2026**. Xcode 26.6 built the iOS preview for arm64 and x86_64 simulator. The earlier [run 41375913293](https://github.com/DruHustle/pamofi/actions/runs/41375913293), for source checkpoint `cd7399af`, also passed both jobs. Consult the pull request and Actions for subsequent exact-source results; artifact names and bundled source metadata identify each actual compiled revision. Native builds remain separate from cookie/device qualification and production signing.

### Earlier verified artifact record

Both native compilation jobs succeeded on **2026-11-02** in [workflow run 41373579356](https://github.com/DruHustle/pamofi/actions/runs/41373579356). The branch head was `649a5625dec4ec69715aa0225ae4a022ad407ddd`; the pull-request workflow compiled GitHub's merge commit `443cab073457bfdf238788daf08e38202c6af279`, which appears in the artifact names and source metadata.

| Output | Artifact | Uploaded archive size | Evidence |
| --- | --- | --- | --- |
| Android debug APK | [13110367862](https://github.com/DruHustle/pamofi/actions/runs/41373579356/artifacts/13110367862) | 3,949,802 bytes | Gradle 8.14.3 reported BUILD SUCCESSFUL; artifact upload completed. |
| Unsigned iOS simulator app | [13110560776](https://github.com/DruHustle/pamofi/actions/runs/41373579356/artifacts/13110560776) | 1,501,207 bytes | Xcode 26.6 reported BUILD SUCCEEDED for arm64 and x86_64 simulator; artifact upload completed. |

These GitHub artifacts expire on **2026-11-16**. The uploaded archive SHA-256 digests are `ada54f0961f0aa292fc2715bf21a1452da6eb7d06992e75052cc2b60bbc62f13` (Android) and `826e780d46dff3a61825ab95570b4ec453e1d16dcbfb8d89c79c0452b2c8e332` (iOS). Each archive also contains a checksum for its enclosed native binary/archive. The limitations below still apply: this run proves native compilation and packaging, not device behavior or connected production service acceptance.

## What the artifacts are

- Android: a debug APK signed with the disposable Android debug key. It is not a release-signed APK/AAB or a Google Play submission.
- iOS: an unsigned Release simulator `App.app` inside a tar archive, preserving executable permissions. It is not a device-installable IPA, TestFlight build or App Store submission. Use an iOS simulator compatible with the artifact's architecture and SDK. New artifacts record the build configuration explicitly; older checkpoints above used the previous simulator configuration.
- Both are **API-unconfigured previews**. The workflow explicitly leaves `VITE_PAMOFI_API_BASE_URL` empty, so the app cannot submit credentials, perform purchases, send SMS or connect through a backend. No provider or signing secrets are used.

The customer interface supports the private native HTTPS transport above. Configuration alone does not qualify physical-device storage, relaunch, session recovery, network transitions or accessibility. The server keeps `mobileCookies` false until both native flags are explicitly enabled; physical-device acceptance must be recorded separately from that configured gate and from native compilation.

## Toolchains and local commands

Capacitor 8 requires Node 22 or later, Xcode 26 or later and an iOS 15 minimum deployment target. The Android project uses Java 21, SDK 36 (minimum device API 24), AGP 8.13.2 and the checked-in Gradle 8.14.3 wrapper. The workflow uses Node 24.22.1, Java 21 and a macOS 26 runner whose Xcode version is checked at runtime.

From this directory, build Android after installing Java 21 and the Android 36 SDK:

```sh
npm ci
npm run build
npx --no-install cap sync android
cd android
bash ./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug
```

For the unsigned iOS Release simulator build on a Mac with Xcode 26 or later:

```sh
npm ci
npm run build
npx --no-install cap sync ios
xcodebuild -project ios/App/App.xcodeproj -scheme App \
  -configuration Release -sdk iphonesimulator \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath native-build/ios \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= \
  DEVELOPMENT_TEAM= ONLY_ACTIVE_ARCH=NO build
```

Official requirements: [Capacitor 8 migration guide](https://capacitorjs.com/docs/updating/8-0) and [environment setup](https://capacitorjs.com/docs/getting-started/environment-setup). The official GitHub [macOS 26 runner image](https://github.com/actions/runner-images/blob/main/images/macos/macos-26-Readme.md) documents installed Xcode versions. Workflow actions are pinned to verified commits in the official `actions` repositories.

### Separate Xcode and iOS 27.2 qualification

Manual **Build PasoFi native previews** runs may select `ios_toolchain=27.2`.
The default `current` option retains the existing macOS 26 build and installed
observer environments, including the iOS 26 Home-return investigation. Separate
toolchain runs use separate concurrency groups. This option does not publish a
build. Its source-bound build and installed observations are prerequisites for
the internal iOS store-toolchain migration described below.

The 27.2 option uses GitHub's standard `xcode-27` ARM64 runner and explicitly sets
`DEVELOPER_DIR=/Applications/Xcode_27.2.app/Contents/Developer`. It requires Xcode
27.2 build `27B52` and both iPhoneOS and simulator SDK version 27.2. The installed
observer verifies those build values in the exact packaged application, then
selects the available **iPhone 17 on iOS 27.2**. It does not fall back to another
runtime. The independent observer uses the same selected Xcode, and retained
observations include its Xcode version, requested toolchain, runtime inventory
and selected device. Existing source/hash, connection, navigation and payment
assertions still apply. Direct installed-observer dispatches must select the
same toolchain used to build the supplied archive.

The official [runner image inventory](https://github.com/actions/runner-images/blob/main/images/macos/xcode-27-arm64-Readme.md)
lists Xcode 27.2, its SDKs and iOS 27.2 simulators. GitHub's
[runner reference](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)
lists `xcode-27` as a standard runner, free for this public repository; the paid
`xcode-27-xlarge` runner is not selected. Runner images can change, so the runtime
checks are authoritative. A missing or interrupted runtime fails qualification;
it is not retried into a passing application result. Actual successful 27.2 build
and installed-observer evidence remains required before changing store tooling.

### Internal iOS release toolchain

The internal release workflow uses the standard `xcode-27` runner for both its
credential-free Apple upload-tool check and signed iOS job. Both select
`/Applications/Xcode_27.2.app/Contents/Developer` and require Xcode 27.2 build
`27B52` with matching iPhoneOS and simulator SDK 27.2 before release work.
The credential-free check also verifies the existing Ruby `xcodeproj` dependency
used by release preparation on this runner.
The exported PasoFi IPA must independently report that exact Xcode/device SDK
and `MinimumOSVersion=15.0`. The sanitized signing receipt retains these actual
`iosToolchain` fields. The deployment target remains iOS 15; no signing identity,
merchant selection, entitlement, upload destination or protected check name is
changed by this toolchain selection.

Retain successful current-source 27.2 simulator/device compilation and strict
installed-observer evidence before approving the migration for publication.
The existing exact-main source checks and one-dispatch upload rules still apply.
A subsequent iOS-only delivery uses the next independently verified unused build
counter and requires processed-build/internal-group readback in App Store Connect.

### Verified Onesa sign-in return

The signed apps support `https://pasofi.mobile.onesa.eu/native/onesa-callback.html`.
Set `PASOFI_ASSOCIATED_IOS_APP_ID` to the production app's verified
application identifier, including its Apple app ID prefix. Set
`PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256` to the Android app-signing certificate
fingerprints for the distributed builds, in colon-delimited SHA-256 notation.
Use the Play app-signing certificate for Play distribution. Supply a comma
separated list if more than one distribution signing certificate is approved.

Build the canonical web app with those settings. Verify both association files
at their HTTPS `/.well-known/` URLs, with no redirects. Register the exact
return URL on each native Auth0 client in use. Verify the signed iOS build has both
`applinks` and `webcredentials` for the canonical host, and verify the Android
App Link after installing the signed app. Set
`PASOFI_ONESA_VERIFIED_NATIVE_CALLBACK=true` after both associations and
Auth0 callbacks are qualified. The application binds each in-flight
transaction to its original callback and still uses a one-time S256 verifier.

To use the shared public client on both platforms, set
`PASOFI_ONESA_NATIVE_CLIENT_ID` after the verified return is qualified. The
native client must differ from the confidential web client. The identity
service exposes direct customer registration with
`PASOFI_ONESA_DIRECT_SIGNUP=true` after Identity enrollment is commissioned
for the exact callback. Set `PASOFI_ONESA_SESSION_DAYS` only with managed
session renewal and provider rotation enabled. The value is the absolute
PasoFi session lifetime in whole days, at most 30.
`PASOFI_ONESA_CUSTOMER_SESSION_DAYS` sets it for customers only. Both concern
customers. With managed session renewal, staff stay signed in as long as they
keep working: each renewal moves the end 90 days ahead. No new app build is
needed for that, because the staff page opens in the in-app browser page
(iPhone and iPad) or in the default browser (Android). Face ID, the fingerprint
or the screen lock then confirms staff changes on that page, not in the app.

### Deployed native connection and purchase entry checks

The Android release-packaging workflow additionally installs an API-configured
Release APK on an emulator using an ephemeral QA signing key. The native preview
workflow builds a separate API-configured, ad-hoc-signed iPhone simulator package
with the simulator keychain entitlement, then verifies its exact artifact hash in
the installed-iOS workflow. These are distinct from the API-unconfigured previews
and the production-signed store releases.

Ordinary PR checks observe the deployment's published gate and may pass when it
is explicitly disabled or unreachable. To require a working connection, manually
run **Android release packaging** and **Build PasoFi native previews** on the exact
reviewed source with `require_native_connection=true`. A direct dispatch of
**Qualify an installed iPhone simulator release** uses `require_connection=true`
alongside the configured build's run ID and archive SHA-256. Disabled, unavailable
or browser-only fallback states cannot pass this strict mode.

Strict mode first makes three read-only requests with the native protocol header:
capabilities must advertise version 1 and `mobileCookies: true`, the fresh guest
session must receive `401 not_authenticated` without a cookie, and sites must be
readable. It then requires the installed app's real native Sign in entry. The same
server probe can be run from this directory with:

```sh
python3 scripts/check-native-connection.py --origin https://pasofi.mobile.onesa.eu
```

After a connected guest entry, both installed observers open the published Flex
bundle and inspect the payment choices. They may use one explicitly offered
`Retry availability` or `Retry bundles` control, preserving that recovery in the
log. Unknown availability remains unqualified. An observed service pause or
disabled checkout never emits a positive purchase marker.

Android accessibility can expose a card button underneath the fixed bottom bar.
Before choosing an offer, retry or payment tab, the observer positions its real
bounds between the shared header and navigation using bounded page swipes. It
retains each observed frame and refuses to tap if the control remains covered;
the same checkout and untouched-consent assertions still determine acceptance.

`PASOFI_NATIVE_CASH_AND_ONLINE_CHOICES_CONFIRMED` records the actual two payment
tabs. `PASOFI_NATIVE_FLEX_CARD_ELIGIBILITY_CONFIRMED` requires the offered mobile
method label `Card` to be visible and the pay button to be enabled, which the app
allows only once the offered method accepts the bundle's price. The
observer leaves consent unchecked and never submits an order, creates a pairing
code, presents a payment sheet or authorizes a wallet. The provider's method name
alone does not qualify wallet payments. Use the actual positive markers when
reporting purchase entry readiness; a successful workflow that observed a paused
gate supplies no such evidence.

The installed iOS observer also compares the real header control frames with Home
on account, history, voucher, usage and Flex cash/online entry. History and Account
must omit the old top tools row; any signed-out authentication controls must follow
the destination heading. Usage sits in History next to Purchases and shows usage only. The connection screen opens from
**Connect to Wi-Fi** on Home; the connected browser journey covers both, and the
guest observer does not require a removed My WiFi pill. The shared Home header replaces the old Back to PasoFi
return control in both installed observers. The iOS observer checks the
restored Home study image/copy and Compare bundles destination, plus Home/Help
discovery of the owner-published locations without opening directions. Its cash
inspection records the pairing action and opens the native bundle picker once,
without selecting an option or creating a pairing. Flex must remain selected
after dismissal. A visible Three Week row and the retained picker screenshot are
required evidence; a collapsed label, hidden picker-wheel row or AX row height
alone does not establish one-line native rendering.

The installed workflow retains the exact source SHA and XCTest result bundle for
three days and exports its attachments for direct screenshot review without Xcode.
Review the actual positive destination,
header, Home, location and purchase markers together with the native screenshots;
an unqualified service state supplies no positive account-content evidence.

This verifies the deployed public protocol and native guest entry. It creates no
account or payment, changes no deployment flag, and does not establish signed
physical-device authentication, session persistence, browser-return associations,
wallet authorization or hotspot acceptance. Keep those results separate in the
release record; the complete acceptance procedure remains in
[the native connection contract](../../NATIVE_CUSTOMER_CONNECTION.md).
