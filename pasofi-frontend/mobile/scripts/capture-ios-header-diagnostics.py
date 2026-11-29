#!/usr/bin/env python3
"""Export the one fixed simulator diagnostic file after the UI observation.

No UI action is retried. No arbitrary app file or system log is collected.
Capture qualification describes the trace, never the outcome of the UI tests.
"""
import json
import math
import os
from pathlib import Path
import re
import subprocess
import time


NATIVE_KINDS = {
    'WINDOW_CREATED', 'WINDOW_KEY', 'WINDOW_RESIGN_KEY', 'SCENE_ACTIVE',
    'SCENE_INACTIVE', 'SCENE_BACKGROUND', 'SCENE_FOREGROUND',
    'TOUCH_BEGIN', 'TOUCH_END', 'TOUCH_CANCEL', 'FLUSH_REQUEST',
}
JS_KINDS = {
    'READY', 'RENDER_COMMITTED', 'AVATAR_CLICK', 'BRAND_CLICK',
    'OPEN_ENTER', 'OPEN_ABORTED', 'OPEN_STATE_REQUESTED', 'OPEN_SCROLL_DONE', 'OPEN_THROW',
    'LEAVE_ENTER', 'LEAVE_REFRESH_DONE', 'CHECKOUT_CLEAR_DONE', 'HISTORY_BEFORE', 'HISTORY_AFTER', 'LEAVE_STATE_REQUESTED', 'LEAVE_THROW',
    'CHOOSE_ENTER', 'CHOOSE_STATE_REQUESTED', 'CHOOSE_SCROLL_DONE',
    'ACCOUNT_RENDER_ERROR', 'WINDOW_ERROR', 'UNHANDLED_REJECTION',
    'POINTERDOWN_C', 'POINTERDOWN_B', 'POINTERUP_C', 'POINTERUP_B', 'POINTERCANCEL_C', 'POINTERCANCEL_B',
    'MOUSEDOWN_C', 'MOUSEDOWN_B', 'MOUSEUP_C', 'MOUSEUP_B', 'CLICK_C', 'CLICK_B',
}
NATIVE_FIELDS = [
    'keyWindow', 'sceneActivationState', 'applicationState', 'windowFirstResponder', 'webViewFirstResponder', 'rootFirstResponder',
    'touchPhase', 'touchUptimeSeconds', 'windowX', 'windowY', 'webViewX', 'webViewY', 'touchView',
    'windowWidth', 'windowHeight', 'webViewWindowX', 'webViewWindowY', 'webViewWidth', 'webViewHeight',
    'contentOffsetX', 'contentOffsetY', 'insetTop', 'insetLeft', 'insetBottom', 'insetRight',
    'adjustedInsetTop', 'adjustedInsetLeft', 'adjustedInsetBottom', 'adjustedInsetRight',
    'scrollBoundsX', 'scrollBoundsY', 'contentWidth', 'contentHeight', 'dragging', 'decelerating', 'tracking',
    'bounces', 'zoomScale', 'safeAreaTop', 'safeAreaBottom', 'tapCount', 'windowLevel',
]
JS_FIELDS = [
    'target', 'route', 'accountOpen', 'clientX', 'clientY', 'scrollX', 'scrollY',
    'visualOffsetTop', 'visualPageTop', 'visualHeight', 'visualScale', 'innerWidth', 'innerHeight',
    'defaultPrevented', 'eventPhase', 'isTrusted', 'readyState', 'hidden', 'eventTimestamp',
]


def number(value):
    return type(value) in (int, float) and math.isfinite(value) and abs(value) <= 1e15


def validate_trace(value):
    expected = {'version', 'nativeRows', 'nativeDropped', 'jsRows', 'jsDropped', 'jsStatus'}
    if not isinstance(value, dict) or set(value) != expected or value['version'] != 1:
        raise ValueError('schema')
    if value['jsStatus'] not in {'available', 'missing', 'error', 'invalid'}:
        raise ValueError('status')
    for name in ('nativeDropped', 'jsDropped'):
        if type(value[name]) is not int or not 0 <= value[name] <= 1000000:
            raise ValueError('dropped')
    for name, allowed, fields, limit in [
        ('nativeRows', NATIVE_KINDS, NATIVE_FIELDS, 512), ('jsRows', JS_KINDS, JS_FIELDS, 4096),
    ]:
        rows = value[name]
        if not isinstance(rows, list) or len(rows) > limit:
            raise ValueError('limit')
        for index, row in enumerate(rows):
            if not isinstance(row, list) or len(row) != 4:
                raise ValueError('row')
            sequence, epoch_ms, kind, values = row
            if type(sequence) is not int or sequence != index + 1 or not number(epoch_ms):
                raise ValueError('sequence')
            if not isinstance(kind, str) or kind not in allowed:
                raise ValueError('kind')
            if not isinstance(values, list) or len(values) != len(fields) or not all(map(number, values)):
                raise ValueError('values')
    return value


def capture_status(trace):
    if trace['nativeDropped'] or trace['jsDropped']:
        return 'UNQUALIFIED_RECORD_LIMIT'
    if trace['jsStatus'] != 'available':
        return 'UNQUALIFIED_JS_UNAVAILABLE'
    if not {'WINDOW_CREATED', 'FLUSH_REQUEST'} <= {row[2] for row in trace['nativeRows']}:
        return 'UNQUALIFIED_NATIVE_INCOMPLETE'
    if not {'READY', 'RENDER_COMMITTED'} <= {row[2] for row in trace['jsRows']}:
        return 'UNQUALIFIED_JS_INCOMPLETE'
    return 'QUALIFIED'


def main():
    output = Path(os.environ['RUNNER_TEMP']) / 'pasofi-installed-client'
    output.mkdir(parents=True, exist_ok=True)
    tooling = []
    status = 'UNQUALIFIED_CAPTURE_FAILED'

    def command(label, arguments):
        result = subprocess.run(['xcrun', 'simctl', *arguments], capture_output=True, text=True, timeout=15)
        # Never retain arbitrary process output or app-container paths.
        tooling.append({'command': label, 'exit': result.returncode})
        if result.returncode:
            raise RuntimeError(label)
        return result.stdout.strip()

    try:
        device = os.environ.get('PASOFI_SIMULATOR', '')
        if not re.fullmatch(r'[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}', device):
            status = 'UNQUALIFIED_SIMULATOR_UNAVAILABLE'
            return
        container = Path(command('get_app_container', ['get_app_container', device, 'com.onesa.pasofi', 'data']))
        if not container.is_absolute():
            status = 'UNQUALIFIED_CONTAINER_PATH'
            return
        source = container / 'Library/Caches/PasoFiHeaderDiagnostic-v1.json'
        if source.exists():
            status = 'UNQUALIFIED_PREEXISTING_CAPTURE'
            return
        command('open_fixed_flush_url', ['openurl', device, 'com.onesa.pasofi://diagnostic/flush-header'])
        deadline = time.monotonic() + 20
        while not source.exists() and time.monotonic() < deadline:
            time.sleep(0.2)  # Wait for the one atomic export, never retry a tap.
        if not source.is_file():
            status = 'UNQUALIFIED_FLUSH_MISSING'
            return
        if source.stat().st_size > 2_000_000:
            status = 'UNQUALIFIED_CAPTURE_SIZE'
            return
        try:
            trace = validate_trace(json.loads(source.read_text(encoding='utf-8')))
        except (ValueError, TypeError, UnicodeError):
            status = 'UNQUALIFIED_CAPTURE_SCHEMA'
            return
        status = capture_status(trace)
        trace['rowFields'] = ['sequence', 'epochMs', 'kind', 'values']
        trace['nativeFields'] = NATIVE_FIELDS
        trace['jsFields'] = JS_FIELDS
        trace['codes'] = {
            'jsTarget': {'other': 0, 'brand': 1, 'avatar': 2, 'headerHelp': 3, 'navHome': 4, 'navBundles': 5, 'navHistory': 6, 'navAccount': 7},
            'jsRoute': {'unknown': -1, 'home': 0, 'bundles': 1, 'history': 2, 'account': 3, 'help': 4, 'locations': 5},
            'nativeTouchView': {'none': 0, 'window': 1, 'webView': 2, 'webContent': 3, 'scrollView': 4, 'scrollIndicator': 5, 'other': 6},
        }
        (output / 'HEADER_DIAGNOSTICS.json').write_text(json.dumps(trace, indent=2, allow_nan=False) + '\n')
        tooling.append({'nativeRows': len(trace['nativeRows']), 'jsRows': len(trace['jsRows'])})
    except (OSError, RuntimeError, subprocess.TimeoutExpired):
        pass
    finally:
        line = 'PASOFI_HEADER_TRACE_CAPTURE ' + status + '\n'
        (output / 'HEADER_DIAGNOSTIC_STATUS.txt').write_text(line)
        (output / 'HEADER_DIAGNOSTIC_TOOLING.json').write_text(json.dumps(tooling, indent=2) + '\n')
        print(line, end='')


if __name__ == '__main__':
    main()
