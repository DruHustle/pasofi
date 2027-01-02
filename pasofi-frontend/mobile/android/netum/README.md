# NETUM receipt printing on Android

The Android app prints paid 58 mm receipts on the NETUM **NT-1809** and **NT-1809DD**, the same candidates as the [iPhone route](../../ios/netum/README.md). The agent's staff page hands a single-use link to the app. The app connects to the printer the operator confirms, sends one receipt and reports it as **submitted**.

## Transport

NETUM lists a version 201 SDK for Android on its [NT-1809/8003 SDK page](https://www.scandocs.net/en/downloads/printer-nt-1809-8003-series-sdk/), but publishes no licence or redistribution terms for it. The app therefore links no NETUM code. It uses Android's Bluetooth Serial Port Profile (SPP, UUID `00001101-0000-1000-8000-00805F9B34FB`) and standard ESC/POS commands:

| Step | Bytes |
| --- | --- |
| Reset | `ESC @` |
| Raster, in bands of up to 128 rows | `GS v 0 0 xL xH yL yH` followed by 1 bit per dot, most significant bit first |
| Feed past the tear bar | `ESC d 4` |

A raster is at most 384 dots (48 bytes) wide and 2400 rows tall. `EscPos.text` also offers a plain ASCII text mode. The receipt screen sends a raster with the same content as the iPhone receipt: outlet, bundle and duration, cash paid, sale reference, sale and start-by dates, a **Duplicate copy** mark on reprints, `3 phones at once` and the line `Enter the same code on each phone.` for a bundle for several phones, the grouped voucher code and a QR code (error correction M) for `https://hotspot.pasofi.mobile.onesa.eu/connect#voucher?code=…`. ZXing core 3.5.3 (Apache-2.0) builds the QR modules, which are painted straight into the 1-bit raster so they stay sharp.

SPP reports no paper status. A completed write means the printer accepted the bytes, not that paper emerged.

## Flow

1. The agent taps **Print with PasoFi** on a paid receipt for a configured 58 mm system printer. The staff page asks the server for a ticket and shows **Open PasoFi to print** with `https://hotspot.pasofi.mobile.onesa.eu/native/receipt-print.html#ticket=…`. The ticket is valid for 90 seconds and can be used once.
2. Android opens PasoFi through the verified App Link. `MainActivity` removes the link from the intent before Capacitor sees it and starts the non-exported `ReceiptPrintActivity`. A malformed or reused link shows that the link expired.
3. The operator taps **Find nearby printers**. Paired printers appear at once; discovery runs for up to 15 seconds and hides phones, computers, audio and other non-printer classes. Each entry shows the Bluetooth name and the last two address bytes.
4. The operator selects the printer and the model printed on its label, then taps **Print receipt**. The app connects (30-second limit) and only then claims the ticket.
5. The app renders the receipt, writes it in 4 KB chunks, waits for the Bluetooth buffer to drain and disconnects. It records `unknown`/`submission_unverified` after a complete write, or `failed`/`platform_unavailable` if nothing could be sent. The screen asks the operator to check the paper.

Nothing is retried automatically. A failed connection leaves the ticket unclaimed, so the operator can pick another printer while the link is valid. Leaving the screen disconnects the printer.

The claim and result requests go to `https://pasofi.mobile.onesa.eu/api/native/receipt-print/…` with the ticket alone: no cookies, `Origin`, `Authorization` or staff session, no redirects and no retries.

## Permissions

| Android version | Declared | Asked when scanning |
| --- | --- | --- |
| 12 and later | `BLUETOOTH_SCAN` (`neverForLocation`), `BLUETOOTH_CONNECT` | **Nearby devices** |
| 11 and earlier | `BLUETOOTH`, `BLUETOOTH_ADMIN`, `ACCESS_FINE_LOCATION` (all `maxSdkVersion="30"`) | **Location**, needed for discovery only |

Connecting requires `BLUETOOTH_CONNECT` on Android 12 and later. Without scan or location permission the app still lists printers already paired in Android settings. Bluetooth is declared optional, so devices without it can still install PasoFi and see that printing is unavailable.

## Enable the Android route

Follow this order. The flags stay off in production until the owner completes it.

1. Build the hotspot assets with `PASOFI_ONESA_ANDROID_APP_LINK_CERT_SHA256` set to the release signing certificate fingerprint, plus the Play App Signing fingerprint if Google Play re-signs the app. The hotspot build now emits `/.well-known/assetlinks.json` alongside the iOS association. The gateway's `hotspot-portal.conf` serves it to hotspot requests.
2. Deploy, then check that `https://hotspot.pasofi.mobile.onesa.eu/.well-known/assetlinks.json` returns this JSON with status 200 and no redirect.
3. Distribute the Android build only after step 2. On Android 11 and earlier, Android verifies every `autoVerify` host of the app together. Until the hotspot host serves `assetlinks.json`, the existing Onesa sign-in link on `pasofi.mobile.onesa.eu` stops opening the app on those versions.
4. On the device, run `adb shell pm get-app-links onesa.pasofi` and confirm both hosts show `verified`. To retry verification, run `adb shell pm verify-app-links --re-verify onesa.pasofi`.
5. Before a Play release, update the Play Console permission and data-safety answers. This build adds Bluetooth permissions and, on Android 11 and earlier only, location for printer discovery. The app does not collect or share location.
6. Set `PASOFI_NETUM_PRINT_ENABLED=true`, which also enables iOS, and `PASOFI_NETUM_ANDROID_PRINT_ENABLED=true` for prepaid-access. The Android flag has no effect without the shared flag. While it is off, Android shows only the browser print path.

## Bench test on a physical device

Use a QA agent account, a test outlet and a sanitized receipt reference. Record the Android version, device, app build, printer model and firmware, and what printed.

1. Install the internal build on an Android 12+ phone. If available, also use an Android 8–11 device.
2. Charge and power on the NT-1809DD with 58 mm paper. Optionally pair it in **Settings → Connected devices → Pair new device**. NETUM printers commonly use PIN `0000` or `1234`; check the printer's manual.
3. With both flags enabled, sign in to the staff page in Chrome on the same device. Configure a 58 mm system printer for the outlet in **Printer settings** and tap **Test in PasoFi**, then **Open PasoFi to print**. A test receipt carries no voucher.
4. In PasoFi, tap **Find nearby printers** and grant **Nearby devices**. Confirm the printer appears and pick it. Select the model on its label and tap **Print receipt**. Expect **Receipt sent** and a receipt that reads "PasoFi / Test receipt / 58 mm paper". The job history should show **Unconfirmed**.
5. Print a paid receipt with **Print with PasoFi**, then a reprint. Check the text fits the paper, the duplicate mark, the voucher code, and that the QR scans and redeems on the outlet's customer Wi-Fi.
6. Check the failure paths. Each must leave the voucher available and print nothing twice:
   - Printer off: the connection fails within about 30 seconds and nothing is retried.
   - Bluetooth off: the app asks to turn it on.
   - **Nearby devices** denied: the app explains the permission.
   - Link opened after 90 seconds, or a second time: the app shows the expired-link message.
   - App switched away while sending: the app reports the interruption.
   - Paper out or cover open: the app still reports **sent**, because SPP returns no status. Confirm the history shows **Unconfirmed**.
7. If the NT-1809DD never appears in discovery and cannot be paired in Android settings, it exposes only Bluetooth Low Energy. Report that result: this transport needs classic SPP, and BLE support would be a separate change.

## Tests

- `app/src/test/java/onesa/pasofi/netum/` holds the JVM tests run in CI by `:app:testDebugUnitTest`. They cover:
  - the transport state machine: consent, permissions, scan limits, connect deadline, no retry, drop handling, chunked writes and drain;
  - ESC/POS encoding, link parsing, permission sets and claim validation;
  - the HTTP client: no ambient credentials, redirects or retries.
- `app/src/androidTest/java/onesa/pasofi/netum/` holds the device tests, run on an emulator with `:app:connectedDebugAndroidTest`. They cover:
  - rendering with device fonts, including a QR decode of the raster;
  - the print screen's link handling and its layout clear of the system bars.
