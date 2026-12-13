# Internal mobile store pipeline

The repository owns `.github/workflows/mobile-internal-release.yml` and its local
`scripts/mobile_release/` implementation. Pull requests run credential-free native
source and release-contract checks. Publication is an explicit `workflow_dispatch`
on **current main**, with the exact reviewed `source_sha`, a deliberately chosen
unused positive `build_number`, and `android`, `ios`, or `both`.

### Replacement distribution

Use `onesa.pasofi` and the display name **PasoFi** on both platforms.
Treat the old internal build 14 as a separate installation. Remove it from
test devices before exercising the shared login and payment return schemes.
Do not copy the previous store IDs, tester assignments or signing metadata.

Create a Google Play record, verify its upload key and app signing certificate,
and use the signed `android_artifact_only` path for the initial console upload.
Grant the publisher access only to the intended record. Confirm the registered
Apple organization team, explicit App ID, associated domains and distribution
profile before TestFlight. Verify both domains against the new public signing
identities, recheck installed login and signed checkout, and record fresh
acceptance evidence. The old app's test results do not qualify this package.

### Validate both platforms without signing

In Actions, select Internal mobile store release on main. Supply the current main
commit and proposed build number, keep the default `platform=validate` and leave
the optional switches off. This checks the reviewed source, all seven required
product checks, the app and release tests, and the Apple upload tools. It has
no access to the protected signing environment. Validation reserves no build
number. A new dispatch is required to distribute a build.

Each main update now runs the Android packaging check and the installed iPhone
simulator journey even when only a service changed. Their check names are in
`.github/mobile-release.json`. Confirm both are green for the same revision.
The Android build disables template signing before the build configuration
locks. The signing step independently verifies the unsigned input.

### Publish to internal testers

For automated Play publication (`android` or `both` with `android_artifact_only=false`),
an authorized operator must inspect this app's Google
Play Console Publishing overview immediately before dispatch. Confirm there are
no unrelated changes ready to send for review and no concurrent Console/API writer.
Set `play_console_reviewed=true` only after that fresh observation. The input
defaults to false on every dispatch; an unset or false value stops Android/both
before build or signing work. This is an operational check that an already
authorized operator or assistant can perform, not a request for new permission.
If the Console state cannot be checked, leave the input false and do not dispatch
Android. An iOS-only release does not require this Google Play observation.

For the owner-approved PasoFi English default listing, choose
`apply_approved_play_listing=true` on an Android publishing dispatch. Confirm
that the approved English listing is the only agreed metadata change pending,
in addition to this Internal testing release. This option updates the app-wide
listing using the pinned copy and four image files in
`scripts/mobile_release/play-listing/en-US`. It uses the same Google publisher
identity and edit as the Android bundle. The uploader checks the listing copy
and image hashes in Play before committing. It stops on unrecognized existing
English copy or images. Leave this option off for ordinary Internal releases.

Automated Play uploads also require `GITHUB_RUN_ATTEMPT=1`. GitHub's **Re-run jobs**
reuses old inputs, so it cannot supply a fresh Console observation. The early
workflow gate and uploader both reject missing, malformed or later attempts.
Inspect any previous provider outcome first, then make a new dispatch after
checking the Console again. Do not use a rerun to replay an uncertain upload.

For manual internal-track distribution, select `android_artifact_only=true`.
The protected workflow verifies the current main SHA and CI results, applies the
requested build number, signs the AAB with the existing Play upload key, and
verifies its signature, package and embedded web assets. It retains the AAB and
receipt without obtaining publisher credentials or creating a Google Play edit.
`platform=both` can still send the matching iOS build to its internal TestFlight group.

On the computer that will attach the bundle in Play Console, run the handoff
command with an authenticated GitHub CLI session and Python 3.11 or later.
Supply the reviewed run ID, source SHA, marketing version, and build counter.

```sh
python3 scripts/mobile_release/download_android_handoff.py \
  --run-id "$RUN_ID" --source-sha "$SOURCE_SHA" \
  --version "$MARKETING_VERSION" --build-number "$BUILD_NUMBER" \
  --output "$HOME/Downloads/pasofi-${MARKETING_VERSION}-${BUILD_NUMBER}.aab"
```

The command downloads the raw bundle and receipt from the same successful
protected dispatch. It checks GitHub's digests, the signed release receipt,
and the Android bundle structure before installing the file. It uses read-only
GitHub access. In Play Console, choose the app's Internal testing track and
confirm its release summary contains only the intended build before rolling out.
If the Console also proposes submitting unrelated listing changes, preserve
the draft and stop before submission. Verify the internal release in Play Console
and on an eligible tester device.

Play Console also offers Internal App Sharing as a separate tester delivery
option. It uses a different signing certificate, install links, and a
device opt-in. Before considering a sharing upload, confirm the approved
downloaders are restricted by email list in Play Console. The Android Publisher
API can upload to Internal App Sharing but provides no readback of its audience
setting. Use the existing Internal testing track for in-place updates to the
installed track build.

The workflow runs source checks first, then builds, signs, verifies and uploads the
same artifact. Its protected environment is **mobile-internal**, restricted to main.
The committed marketing version and existing app identifiers remain authoritative.
Only the disposable runner checkout receives the supplied native build counter.
Record that counter with the source SHA; the pipeline does not guess a new version
or change the checked-in product version. Existing release, staged acceptance and
hardware gates still apply before dispatch. Internal beta distribution does not
establish public launch or physical-device acceptance.

The source check reads the current `main` reference and check runs with the
workflow's read-only GitHub token on public and private repositories. It leaves
checkout credentials disabled and stops if the reference cannot be confirmed
or has moved since dispatch.

The `requiredChecks` list in `.github/mobile-release.json` names the product CI
checks that must have completed successfully on that exact main SHA. The workflow
reads GitHub check runs with a read-only token before preparation and again before
upload. Both platforms also recheck the prepared source, required checks and
current main immediately before signing. Android does this after compilation
for manual and automated builds. iOS does this after CocoaPods and optional
NETUM setup. If main moved during preparation, the job stops before signing.
Only GitHub Actions results from an independent run qualify. A missing,
queued, skipped, cancelled or failed check blocks publication. The release workflow
cannot qualify itself. If path filters omitted a required product workflow on a
new main commit, run that existing qualification workflow for the exact main
commit and inspect its result before dispatching a release.

Packaging snapshots every tracked source file, including backend code, workflows,
lockfiles, file modes and symlinks. Each native preparation step can record changes
only to its named generated project inputs or explicit version counters. All other
tracked changes, staged changes and unexpected untracked source block signing or
upload. The signed receipt binds the prepared-source snapshot digest as well as
the artifact digest; the previous unconditional dirty-tree exception is absent.

## Existing identity

See `.github/mobile-release.json` for this product's package, Xcode target and app ID.
A mismatched package, version, signing certificate, Apple team or provisioning
profile stops before upload. These are existing identifiers, not a migration.

## Protected inputs

Missing values fail preflight with **names only**. Do not place credentials in Git,
workflow inputs, repository variables, command text, artifacts or logs. Configure
values in this repository's protected `mobile-internal` environment.

| Android secret | Purpose |
| --- | --- |
| `ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64` | Base64 bytes of the existing Google Play upload keystore |
| `ANDROID_PLAY_UPLOAD_STORE_PASSWORD` | Its keystore password |
| `ANDROID_PLAY_UPLOAD_KEY_PASSWORD` | The independently confirmed upload-key password |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Existing service-account key, required only when Workload Identity Federation is not configured |

| Android variable | Purpose |
| --- | --- |
| `ANDROID_PLAY_UPLOAD_ALIAS` | Existing upload-key alias |
| `ANDROID_PLAY_UPLOAD_CERT_SHA256` | SHA-256 fingerprint independently read from Play Console |
| `GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER` | Optional full Workload Identity Provider resource name; requires the service-account email below |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL` | Service account already granted access to this Play app; required together with the provider |

### Google Play authentication

Workload Identity Federation uses GitHub OIDC to impersonate the existing Play
publisher service account without exporting a service-account private key. Configure
both nonsecret environment variables together. The PasoFi configuration is:

```text
GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER=projects/756595281178/locations/global/workloadIdentityPools/pasofi-github-internal/providers/github-actions
GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL=pasofi-play-publisher@onesa-mobile-releases.iam.gserviceaccount.com
```

The Android job alone receives `id-token: write`. Its pinned Google authentication
action runs after the signed bundle has been verified, obtains a 30-minute OAuth
access token with only the `androidpublisher` scope, and passes that token only to
the upload step. It creates no credentials file and exports no ambient Google
credentials. This also preserves the prepared-source guard: the action's default
`gha-creds-*.json` file would be an unexpected untracked source file. Dependency
build processes clear the job's OIDC request credentials before running package
tools; Python build children also exclude the ephemeral token and OIDC inputs.

The access token is a runtime credential, not a GitHub secret or variable to save.
Preflight checks configuration without requesting OIDC or contacting Google. A
partially configured provider/email pair, invalid configuration, or missing token
after WIF selection fails closed. It never silently falls back to the JSON key.
With both WIF variables unset, the existing `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`
flow remains supported. Pull requests, source checks and unsigned previews never
run the authentication action. Android upload-key signing remains required in
either authentication mode.

Use a dedicated pool/provider with issuer
`https://token.actions.githubusercontent.com`; keep the provider resource name as
the expected audience. Map `google.subject=assertion.sub` and map the following
claims to identically named custom attributes: `repository_id`,
`repository_owner_id`, `ref`, `ref_type`, `environment`, `event_name`,
`workflow_ref`, and `runner_environment`. The provider condition is:

```text
assertion.repository_id == '1442255592' &&
assertion.repository_owner_id == '51920419' &&
assertion.ref == 'refs/heads/main' &&
assertion.ref_type == 'branch' &&
assertion.environment == 'mobile-internal' &&
assertion.event_name == 'workflow_dispatch' &&
assertion.workflow_ref == 'DruHustle/pasofi/.github/workflows/mobile-internal-release.yml@refs/heads/main' &&
assertion.runner_environment == 'github-hosted'
```

Pin the immutable repository/owner IDs, not only their reusable names. Explicit
environment and branch claims avoid assumptions about GitHub's old and immutable
subject-string formats. On the publisher service account, grant only
`roles/iam.workloadIdentityUser` to this principal set:

```text
principalSet://iam.googleapis.com/projects/756595281178/locations/global/workloadIdentityPools/pasofi-github-internal/attribute.repository_id/1442255592
```

The service account keeps its existing app-only Play permissions: view app
information and release to testing tracks. No domain-wide delegation, project-wide
resource role or service-account key-creation exception is needed. The IAM
Credentials and Security Token Service APIs must be enabled. Retain main-only
deployment restrictions on the `mobile-internal` GitHub environment. A successful
token exchange is authentication evidence; it is not a store upload or a device
acceptance result.

References: [Google's deployment-pipeline federation guide](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines),
[Google authentication action](https://github.com/google-github-actions/auth),
and [GitHub OIDC claims](https://docs.github.com/en/actions/reference/security/oidc).

### Android signing identity

The key password is not assumed to equal the store password. An existing direct APK
`android-distribution` key is not automatically the Play upload key. No replacement
key, reset request, certificate or new store record is generated. The unsigned AAB
must have no signer; the signed output must match the pinned upload certificate and
pass strict signature and bundle validation. React Native ARM64 libraries must meet
16 KB load alignment. CI-only Gradle limits are 4 GiB and two workers; normal project
settings are unchanged.

For Capacitor, both the AAB and exported IPA must contain the existing app ID,
the pinned customer API origin, a nonempty bundled index and every JavaScript
entry that index references. Missing or stale assets, a different origin and a
remote WebView URL stop before upload. Expo IPA validation still requires its
nonempty standalone JavaScript bundle.

| Apple secret | Purpose |
| --- | --- |
| `APPLE_DISTRIBUTION_P12_BASE64` | Existing Apple Distribution certificate with its private key |
| `APPLE_DISTRIBUTION_P12_PASSWORD` | Password protecting that P12 |
| `APPLE_PROVISIONING_PROFILE_BASE64` | Existing exact-app App Store distribution profile |
| `APP_STORE_CONNECT_PRIVATE_KEY` | Existing App Store Connect API private key in PEM/P8 form |

| Apple variable | Purpose |
| --- | --- |
| `APPLE_TEAM_ID` | Existing enrolled team identifier |
| `APPLE_DISTRIBUTION_CERT_SHA256` | Independently verified distribution certificate fingerprint |
| `APP_STORE_CONNECT_KEY_ID` | Existing API key identifier |
| `APP_STORE_CONNECT_ISSUER_ID` | Existing API issuer UUID |
| `APP_STORE_CONNECT_APP_ID` | Existing numeric app record ID |
| `APP_STORE_CONNECT_INTERNAL_GROUP_ID` | Existing internal TestFlight group for that app |

The Apple profile must be unexpired, name the exact bundle ID, contain the pinned
certificate, forbid development debugging and have no device/ad-hoc or enterprise
scope. App ID prefixes can differ from team IDs. Manual signing applies only to the
app target; Pods retain their own build configuration. No automatic provisioning,
new certificate issuance or signing-key export occurs. An ephemeral keychain and
profile are removed in `finally`, including handled interruption, and the hosted
runner's temporary release material is removed after artifact retention.

The TestFlight signing and upload job holds its own store lock. The Google Play
job has a separate lock, so it can proceed while an iOS toolchain job waits for a
runner. Before switching to these locks, confirm that no older dispatch can still
write to the corresponding store.

The macOS release runner pins Xcode 27.2 (27B52) and the iOS 27.2 SDK, CocoaPods and its `xcodeproj` Ruby dependency,
and an altool version supporting `--p8-file-path`; missing tooling fails closed.
Only the IPA/AAB and a sanitized source/version/hash receipt are retained for seven
days. Provisioning/keychain files, P12/P8/keystore files, passwords and provider
responses are never added to artifacts.

## Provider behavior and recovery

### Optional PasoFi Apple Pay signing selection

The iOS job reads the nonsecret protected environment variable
`PASOFI_APPLE_PAY_MERCHANT_ID`. Leave it unset or empty for the existing card-only
build with `App/PasoFiAssociatedDomains.entitlements`. To prepare an Apple Pay
build, the only reviewed value is `merchant.com.onesa.pasofi`, under Apple team
`YSD6XK5CLU`. The helper then selects the already committed
`App/PasoFiStripe.entitlements` for the app target. Do not supply an external
`PASOFI_APPLE_PAY_ENTITLEMENTS` path. Both source files retain the existing
`applinks:pasofi.mobile.onesa.eu` and `webcredentials:pasofi.mobile.onesa.eu` domains.

The selected merchant and entitlement path are frozen into the build context and
sanitized signed receipt. Changing them after preparation blocks signing/upload.
Before importing a signing identity, the helper requires an unexpired App Store
profile for the exact app, team and pinned certificate that explicitly authorizes
the selected merchant. After export, the actual signed app must have exactly that
merchant, the preserved associated domains, and matching resolved Info.plist
settings. A card-only export must have no Apple Pay merchant entitlement. Package
and dependency targets do not inherit these app-specific signing settings.

The environment selection does not update Apple capabilities, regenerate profiles,
create a payment processing certificate, change server wallet flags or enable a
Stripe payment method. Registering the merchant alone is insufficient. Before
selecting it for a release, supply the matching profile and complete the Apple/Stripe
merchant configuration through the existing owner process. A signed entitlement
is not evidence of device wallet acceptance: qualify PaymentSheet on an eligible
signed iPhone, including cancellation, return and server-confirmed order recovery.
Selecting Apple Pay leaves the checked-in native defaults unchanged.

Apple references: [merchant entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.in-app-payments),
[App ID capability and profile updates](https://developer.apple.com/help/account/identifiers/enable-app-capabilities),
and [merchant/payment certificate setup](https://developer.apple.com/help/account/capabilities/configure-apple-pay).

### Store operations

Google Play requires its existing app record, initial console setup, Play App
Signing/upload certificate and internal track. The helper creates one edit, checks
all existing tracks and requires a version code greater than every code they advertise.
It uploads the hash-bound bundle, changes **only internal**, validates,
and commits with `changesInReviewBehavior=ERROR_IF_IN_REVIEW`. It does not replace
production/closed tracks, cancel an active review, retry a failed commit, or fall
back to a public track. However, Google's commit operation can also submit
unrelated Console changes that are already ready for review. The active-review
error flag does not prevent that behavior, so the fresh Console observation above
is required for every Android dispatch. Keep other Console/API writers paused
until this operation finishes; if the observation is no longer current, stop and
check again before another dispatch.

The early workflow check uses this input directly. For provider operations, the
workflow passes the nonsecret observation as `PLAY_CONSOLE_REVIEWED=true` only
to its Android upload step. The uploader independently requires that exact
value and the first run attempt before any OAuth or provider request; neither a
repository/environment variable nor a previous receipt can supply the observation
for a new dispatch.
The acknowledgement is not saved in release state. The pipeline does not add a
`changesNotSentForReview` fallback. A known precommit failure attempts to delete
only its owned edit. A commit with an unknown response stays explicitly unknown
for console inspection.

Apple requires approved API access, the existing app and an existing **internal**
TestFlight group. The helper checks the app's bundle ID and group ownership before
upload. It validates/uploads with Apple's CLI, waits up to 30 minutes for the exact
marketing/build version to process, and assigns that build to the verified internal
group. The receipt then records the assignment. For up to five minutes the job
reads the build's TestFlight beta details. It records `internalBuildState` and
passes only when Apple reports `IN_BETA_TESTING`. If this check fails, inspect
the assigned build, export compliance and internal tester membership in App Store
Connect before taking further action. A tester installation requires a device check.
It creates no groups/testers/invitations and makes no public App Review
submission. Apple export-compliance/account-policy requirements may still block
processing or assignment and must be resolved in the owner's account.

A duplicate version or uncertain upload is not an instruction to choose another
counter and retry blindly. Inspect the recorded artifact digest and exact build in
the provider console first. `upload-started-outcome-unknown` is a failure state, not
proof of publication. Preserve the receipt and complete observation before starting
another upload. Store-side processing, tester eligibility and installation are
separate from a successful upload/track commit.

An Apple upload CLI nonzero exit, timeout or handled interruption is explicitly an
unknown provider outcome. Its receipt remains unknown, temporary API-key files are
removed, and the helper makes no second upload attempt. Generic tool failures do
not claim that no upload occurred.

## Verification

Run `python3 -m unittest discover -s scripts/mobile_release -p 'test_*.py'` and
`python3 scripts/mobile_release/release.py contract` at the root. Tests use synthetic
provider fixtures, temporary signing keys and real OpenSSL signature verification;
they never contact stores or use account credentials. The workflow additionally
installs the native package's committed lockfile, runs its tests/typecheck, and
compiles the actual release for the selected platform before signature validation.

The workflow source and credential-free regressions do **not** establish a signed
or store-accepted release. A successful run must supply the signed artifact digest,
provider receipt, processed internal build/track and installed-device acceptance.
Keep payment wallets, physical controllers, carrier services and other product
capabilities under their existing commissioning gates.

References: [Apple upload guidance](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/),
[Google edits](https://developers.google.com/android-publisher/edits),
[Google bundle upload](https://developers.google.com/android-publisher/api-ref/rest/v3/edits.bundles/upload),
[Google commit review behavior](https://developers.google.com/android-publisher/api-ref/rest/v3/edits/commit),
and [Google Console/API concurrency](https://developers.google.com/android-publisher/concurrency-considerations).
