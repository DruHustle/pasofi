# NETUM receipt printing on iPhone

PasoFi's native transport supports the NETUM **NT-1809** and **NT-1809DD** as candidates for bench qualification. Both are 58 mm printers covered by the [NETUM version 201 iOS SDK](https://www.scandocs.net/en/downloads/printer-nt-1809-8003-series-sdk/). The SDK's `PrinterSDK.h` and `ios Printer SDK usage.pdf` describe in-app Bluetooth discovery, connection, and text or image submission. The guide leaves the Bluetooth profile and paper-completion result unspecified.

## Prepare a device build

Use the [official SDK ZIP](https://cdn.scandocs.net/sdk/printer/201-receipt-printer-sdk-ios.zip) for an authorized development build. The archive's license file covers its sample's IQKeyboardManager component. Confirm NETUM's commercial distribution terms before shipping a build that links its library.

Run the import from the repository root with a local SDK archive and an output path outside the checkout.

```sh
python3 pasofi-frontend/mobile/ios/netum/prepare-sdk.py \
  --archive "$PASOFI_NETUM_SDK_ZIP" \
  --output "$PASOFI_NETUM_SDK_BUILD_DIR"
```

The importer checks the published archive checksum and stages only `PrinterSDK.h` and `libPrinterSDK.a`. A repeated import validates existing matching files. The archive's public instructions and sample project stay outside the app source.

Stock and simulator builds use the same receipt UI with Bluetooth printing unavailable. The NETUM device-link workflow verifies the SDK with the pinned Xcode toolchain. Select **Include the verified NETUM NT-1809 and NT-1809DD driver in the internal iOS build** in the internal store workflow when preparing a TestFlight build equipped for the printer test.

The agent workspace exposes **Test in PasoFi** for a configured 58 mm system printer when `PASOFI_NETUM_PRINT_ENABLED=true`. The app link association on `hotspot.pasofi.mobile.onesa.eu` must include `/native/receipt-print.html`. Build the hotspot assets with the existing `PASOFI_ASSOCIATED_IOS_APP_ID` and verify the deployed association before enabling the prepaid flag. The handset opens the existing PasoFi app, where the agent selects the Bluetooth printer and confirms the model on the label.

## Submit a receipt

Use `PasoFiNetumPrinterTransport.sharedTransport()` on the main thread. The adapter exposes SDK events through `stateDidChange`.

1. Start `scan(withUserConsent:onDiscovery:)` from a foreground operator action.
2. Show the discovery name and let the operator confirm the physical printer and its exact model label. Bluetooth names can be generic. Pass the selected UUID and confirmed model to `connectSelectedPrinter(_:confirmedModel:userConsent:)`.
3. Wait for `.connected`. Use `submitReceiptText(_:userConsent:)` or `submitReceiptImage(_:userConsent:)` on an explicit print action. Raster input is limited to upright images up to 384 by 2400 pixels.
4. Treat a successful call as **submitted**. Confirm that paper emerged before recording a successful print. Automatic retries could produce duplicate receipts.
5. Call `disconnect()` when finished. The transport waits for the SDK's disconnect event before starting a new connection. If the condition persists, reopen PasoFi before choosing another printer.

The Android app prints to the same printers without the vendor SDK. See [the Android NETUM route](../../android/netum/README.md).
