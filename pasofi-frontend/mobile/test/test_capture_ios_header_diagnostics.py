import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / 'scripts/capture-ios-header-diagnostics.py'
spec = importlib.util.spec_from_file_location('capture', script)
capture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(capture)


def fixture():
    return {
        'version': 1, 'nativeDropped': 0, 'jsDropped': 0, 'jsStatus': 'available',
        'nativeRows': [[1, 1000, 'WINDOW_CREATED', [0] * 42], [2, 2000, 'FLUSH_REQUEST', [0] * 42]],
        'jsRows': [[1, 1000, 'READY', [0] * 19], [2, 1001, 'RENDER_COMMITTED', [0] * 19]],
    }


class CaptureTests(unittest.TestCase):
    def test_complete_capture_is_qualified_without_claiming_a_test_pass(self):
        self.assertEqual(capture.capture_status(capture.validate_trace(fixture())), 'QUALIFIED')
        partial = fixture()
        partial['nativeDropped'] = 1
        self.assertEqual(capture.capture_status(capture.validate_trace(partial)), 'UNQUALIFIED_RECORD_LIMIT')
        missing = fixture()
        missing['jsStatus'] = 'missing'
        missing['jsRows'] = []
        self.assertEqual(capture.capture_status(capture.validate_trace(missing)), 'UNQUALIFIED_JS_UNAVAILABLE')

    def test_arbitrary_content_is_rejected_instead_of_exported(self):
        changes = [
            lambda value: value.update(private='private value'),
            lambda value: value.update(jsStatus='private value'),
            lambda value: value['jsRows'][0].__setitem__(2, 'private value'),
            lambda value: value['jsRows'][0][3].__setitem__(0, 'private value'),
            lambda value: value['jsRows'][0][3].__setitem__(0, float('nan')),
            lambda value: value['nativeRows'][0].__setitem__(0, 2),
        ]
        for change in changes:
            value = fixture()
            change(value)
            with self.assertRaises(ValueError):
                capture.validate_trace(value)

    def test_simctl_commands_and_one_atomic_file_export(self):
        with tempfile.TemporaryDirectory() as temp:
            container = Path(temp) / 'app-data'
            source = container / 'Library/Caches/PasoFiHeaderDiagnostic-v1.json'
            device = '12345678-1234-1234-1234-123456789ABC'
            calls = []

            def run(arguments, **kwargs):
                calls.append(arguments)
                if arguments == ['xcrun', 'simctl', 'get_app_container', device, 'com.onesa.pasofi', 'data']:
                    return subprocess.CompletedProcess(arguments, 0, str(container) + '\n', '')
                self.assertEqual(arguments, ['xcrun', 'simctl', 'openurl', device, 'com.onesa.pasofi://diagnostic/flush-header'])
                source.parent.mkdir(parents=True)
                source.write_text(json.dumps(fixture()))
                return subprocess.CompletedProcess(arguments, 0, '', '')

            with patch.dict(os.environ, RUNNER_TEMP=temp, PASOFI_SIMULATOR=device), patch.object(capture.subprocess, 'run', run), contextlib.redirect_stdout(io.StringIO()):
                capture.main()
            output = Path(temp) / 'pasofi-installed-client'
            self.assertEqual((output / 'HEADER_DIAGNOSTIC_STATUS.txt').read_text(), 'PASOFI_HEADER_TRACE_CAPTURE QUALIFIED\n')
            exported = json.loads((output / 'HEADER_DIAGNOSTICS.json').read_text())
            self.assertEqual(exported['nativeRows'], fixture()['nativeRows'])
            self.assertEqual(exported['jsFields'], capture.JS_FIELDS)
            self.assertEqual(len(calls), 2)

    def test_preexisting_file_cannot_be_mistaken_for_a_fresh_capture(self):
        with tempfile.TemporaryDirectory() as temp:
            container = Path(temp) / 'app-data'
            source = container / 'Library/Caches/PasoFiHeaderDiagnostic-v1.json'
            source.parent.mkdir(parents=True)
            source.write_text(json.dumps(fixture()))
            result = subprocess.CompletedProcess([], 0, str(container), '')
            with patch.dict(os.environ, RUNNER_TEMP=temp, PASOFI_SIMULATOR='12345678-1234-1234-1234-123456789ABC'), patch.object(capture.subprocess, 'run', return_value=result) as run, contextlib.redirect_stdout(io.StringIO()):
                capture.main()
            self.assertEqual(run.call_count, 1)
            output = Path(temp) / 'pasofi-installed-client'
            self.assertIn('UNQUALIFIED_PREEXISTING_CAPTURE', (output / 'HEADER_DIAGNOSTIC_STATUS.txt').read_text())
            self.assertFalse((output / 'HEADER_DIAGNOSTICS.json').exists())


if __name__ == '__main__':
    unittest.main()
