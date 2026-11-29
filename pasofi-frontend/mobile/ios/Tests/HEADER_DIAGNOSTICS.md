# Buffered simulator header investigation

This isolated branch investigates the failed initial **My PasoFi** tap retained
from run `46295728309`, source `efb85aed4ea3281336ffc1ace96c8b0f0ebd2aa4`.
The application baseline is main `077426a0c3743b3756f13bb07b8d4299be24e742`.
No navigation, session, payment, scrolling or focus fix is asserted here.

Only a manual `mobile.yml` run on `qa/ios-header-trace-20261129`, with current
toolchain and `require_native_connection=true`, enables the trace. The simulator
build and observer have distinct diagnostic display names. This path compiles
the configured Release simulator once and omits unrelated Android, unconfigured
simulator and physical archive work. Normal PR/main/store paths keep their gates.
The observer still verifies the exact source and archive checksum. Its first tap,
wait predicate and assertions are unchanged; only the old unconditional
`PASOFI_OPENED_ACCOUNT` message is renamed to identify a tap attempt honestly.

## Capture and privacy

`PasoFiHeaderDiagnosticWindow` records native touch begin/end/cancel and key-window
and scene transitions in memory. It forwards `sendEvent` exactly once and changes
no hit testing, recognizers, focus, scroll properties or event disposition.
The page records capture/bubble pointer, mouse-button and click events, fixed
avatar/brand handler stages and committed route/account state. It does not add a
DOM touch handler, query element geometry, or send a bridge call from an event listener.

After the original observation and attachment export, the workflow opens the
exact query-free URL `com.onesa.pasofi://diagnostic/flush-header`. That command is
compiled only for the simulator diagnostic. The owned WebView returns the bounded
memory buffer. Native code validates fixed marker names and numeric fields, then
writes one atomic cache file. The exporter reads only
`Library/Caches/PasoFiHeaderDiagnostic-v1.json` through the app container returned
by `simctl`. It rejects preexisting files, unknown fields or markers, arbitrary
strings, nonfinite numbers and excessive size. No account values, text, URLs,
request/response content, native credentials or general logs are retained.

`HEADER_DIAGNOSTICS.json` includes the complete fixed field-name and code mapping.
Each native or JS row is `[sequence, epochMs, kind, values]`; UTC epoch timestamps
allow comparison with the original XCTest activity timeline. The native touch
coordinates include both window and WebView spaces, viewport/inset/offset state,
dragging/deceleration/tracking state, and fixed hit-view categories. JS rows
include event target category, route/account state, client coordinates, viewport
offsets and event phase/default-prevention state.

## Reading the outcome

The original UI result remains authoritative. A failed assertion remains a failed
observation. `PASOFI_HEADER_TRACE_CAPTURE QUALIFIED` means only that both memory
buffers were exported completely; it does not mean the UI test passed. A passing
instrumented flow is a non-reproduction, never proof of a fix. Passive listeners,
numeric viewport reads and native observation can still alter event timing.

For the exact original tap, compare native `TOUCH_BEGIN`/`TOUCH_END`, DOM
`POINTERDOWN_C`/`POINTERUP_C`/`CLICK_C`, `AVATAR_CLICK`, `OPEN_ENTER`,
`OPEN_ABORTED`, `OPEN_STATE_REQUESTED`, `OPEN_SCROLL_DONE`, and
`RENDER_COMMITTED` with `accountOpen=1`. Missing native delivery, wrong DOM target,
withheld click, a throwing handler and an uncommitted state request are different
failure classes. Preserve the first failure and its screenshot before proposing
a runtime or observer change. Do not add second taps, blind delays or substitute
fallback screens for the requested destination.
