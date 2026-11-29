"""Credential-free altool capability gate on the actual signing runner.

Read both help streams and print fixed capability booleans. This gate neither
creates keys nor authenticates to Apple. Real key selection is established by
the release's existing authenticated validation before its single upload.
"""
import json
import os
import re
import subprocess
import sys

sys.dont_write_bytecode = True
import release
import upload

CAPABILITIES = {
    "explicitP8Path": b"--p8-file-path",
    "apiKey": b"--apiKey",
    "apiIssuer": b"--apiIssuer",
    "validateApp": b"--validate-app",
    "uploadApp": b"--upload-app",
}


def capabilities(output):
    return {name: bool(re.search(rb"(?<![A-Za-z0-9_-])" + re.escape(flag)
                                + rb"(?![A-Za-z0-9_-])", output))
            for name, flag in CAPABILITIES.items()}


def main():
    release.require(sys.platform == "darwin" and os.environ.get("CI") in {"1", "true"},
                    "Altool capability check requires macOS CI")
    credential_names = set(sum((list(values) for values in release.SECRET_NAMES.values()), []))
    credential_names.update(release.EPHEMERAL_CREDENTIAL_NAMES)
    credential_names.add("GITHUB_TOKEN")
    release.require(not any(os.environ.get(name) for name in credential_names),
                    "Altool capability check refuses release credentials")
    streams = upload.altool_help()
    for label, stream in zip(("STDOUT", "STDERR"), streams):
        print("ALTOOL_HELP_" + label + " " + json.dumps(capabilities(stream), sort_keys=True), flush=True)
    print('ALTOOL_KEY_SELECTION_PROOF {"exercised": false, "reason": "requires-actual-release-validation"}', flush=True)
    upload.require_altool_key_path(streams)
    combined = capabilities(b"\n".join(streams))
    release.require(all(combined.values()), "Installed altool does not advertise all required Apple release options")
    print("ALTOOL_RELEASE_CAPABILITIES_ADVERTISED", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        message = str(error) if isinstance(error, ValueError) else "Altool capability check stopped"
        print("Altool capability check failed: " + message, file=sys.stderr)
        sys.exit(1)
