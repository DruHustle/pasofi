"""Download the verified Android handoff from a protected GitHub release run."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import zipfile

sys.dont_write_bytecode = True
from release import build_number, fingerprint, load_config, require, sha256

WORKFLOW = ".github/workflows/mobile-internal-release.yml"
MAX_BUNDLE_BYTES = 512 * 1024 * 1024
MAX_RECEIPT_BYTES = 64 * 1024


def github(endpoint, output=subprocess.PIPE):
    """Use the operator's GitHub CLI session and suppress credentials and redirects in logs."""
    try:
        result = subprocess.run(
            ["gh", "api", "--hostname", "github.com", endpoint],
            stdout=output, stderr=subprocess.PIPE, timeout=180, check=True,
            env={**os.environ, "GH_PROMPT_DISABLED": "1", "GH_DEBUG": ""},
        )
    except (OSError, subprocess.SubprocessError):
        raise ValueError("GitHub read failed; check the existing GitHub CLI login and artifact availability") from None
    return result.stdout


def number_id(value):
    require(type(value) is int and value > 0, "Invalid GitHub run or artifact ID")
    return value


def protected_run(base, run_id, repository, source, call):
    run = json.loads(call(f"{base}/runs/{run_id}"))
    repo = run.get("repository") or {}
    head_repo = run.get("head_repository") or {}
    require(run.get("id") == run_id and run.get("path") == WORKFLOW
            and run.get("event") == "workflow_dispatch" and run.get("head_branch") == "main"
            and run.get("head_sha") == source and repo.get("full_name") == repository
            and head_repo.get("full_name") == repository and repo.get("id") == head_repo.get("id")
            and run.get("status") == "completed" and run.get("conclusion") == "success",
            "Expected a successful protected release dispatch from main at the requested source SHA")
    return number_id(repo.get("id"))


def expected_artifact(artifacts, *, name, run_id, repo_id, source, limit):
    matches = [item for item in artifacts if item.get("name") == name]
    require(len(matches) == 1, f"Expected exactly one GitHub artifact named {name}")
    item = matches[0]
    owner = item.get("workflow_run") or {}
    require(item.get("expired") is False and owner.get("id") == run_id
            and owner.get("repository_id") == repo_id and owner.get("head_repository_id") == repo_id
            and owner.get("head_branch") == "main" and owner.get("head_sha") == source,
            f"GitHub artifact {name} is expired or belongs to a different source run")
    size = item.get("size_in_bytes")
    require(type(size) is int and 0 < size <= limit, f"GitHub artifact {name} size is outside bounds")
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", item.get("digest") or ""),
            f"GitHub artifact {name} has no SHA-256 digest")
    number_id(item.get("id"))
    return item


def download(base, metadata, destination, call):
    with destination.open("xb") as stream:
        call(f"{base}/artifacts/{metadata['id']}/zip", stream)
    digest = sha256(destination)
    require(destination.stat().st_size == metadata["size_in_bytes"]
            and "sha256:" + digest == metadata["digest"],
            f"Downloaded GitHub artifact {metadata['name']} size or digest differs")
    return digest


def read_receipt(archive_path):
    with zipfile.ZipFile(archive_path) as archive:
        members = archive.infolist()
        require(len(members) == 1 and members[0].filename == "receipt.json"
                and 0 < members[0].file_size <= MAX_RECEIPT_BYTES,
                "Expected one small receipt.json in the sign-only receipt archive")
        return json.loads(archive.read(members[0]))


def handoff(config, run_id, source, version, build, output, *, call=github):
    number_id(run_id)
    require(re.fullmatch(r"[a-f0-9]{40}", source), "Expected an exact 40-character source SHA")
    require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version), "Expected the reviewed marketing version")
    build_number(build)
    require(output.suffix == ".aab" and output.parent.is_dir(), "Choose an .aab in an existing output directory")
    require(not os.path.lexists(output), "The Android handoff output already exists")

    repository = config["repository"]
    base = f"repos/{repository}/actions"
    repo_id = protected_run(base, run_id, repository, source, call)
    listed = json.loads(call(f"{base}/runs/{run_id}/artifacts?per_page=100"))
    artifacts = listed.get("artifacts")
    require(isinstance(artifacts, list) and listed.get("total_count") == len(artifacts),
            "Could not read the complete release artifact list")
    binding = {"run_id": run_id, "repo_id": repo_id, "source": source}
    receipt_artifact = expected_artifact(
        artifacts, name=f"internal-android-{source}-{build}", limit=MAX_RECEIPT_BYTES, **binding,
    )
    bundle_artifact = expected_artifact(
        artifacts, name="upload.aab", limit=MAX_BUNDLE_BYTES, **binding,
    )

    with tempfile.TemporaryDirectory(prefix=".pasofi-handoff-", dir=output.parent) as temp:
        work = Path(temp)
        receipt_zip, bundle = work / "receipt.zip", work / "upload.aab"
        download(base, receipt_artifact, receipt_zip, call)
        receipt = read_receipt(receipt_zip)
        expected = {
            "schema": 1, "repository": repository, "appId": config["appId"],
            "sourceSha": source, "version": version, "buildNumber": build,
            "platform": "android", "distribution": "signed-not-uploaded",
        }
        require(all(receipt.get(key) == value for key, value in expected.items()),
                "Signed handoff receipt does not match the requested release")
        fingerprint(receipt.get("signerSha256") or "")
        fingerprint(receipt.get("preparedSourceSha256") or "")
        require(bundle_artifact["digest"] == "sha256:" + (receipt.get("artifactSha256") or ""),
                "GitHub raw AAB digest does not match the signed release receipt")
        digest = download(base, bundle_artifact, bundle, call)
        with zipfile.ZipFile(bundle) as archive:
            require({"BundleConfig.pb", "base/manifest/AndroidManifest.xml"}.issubset(archive.namelist()),
                    "GitHub did not return the raw Android bundle")
        # Publish only verified bytes, atomically and without replacing an earlier bundle.
        bundle.chmod(0o600)
        os.link(bundle, output)
    return digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-id", type=int, required=True)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--build-number", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        digest = handoff(load_config(), args.run_id, args.source_sha, args.version, args.build_number, args.output)
    except (AttributeError, ValueError, KeyError, TypeError, OSError, zipfile.BadZipFile) as error:
        # Protocol errors do not display untrusted response bodies or filesystem paths.
        message = str(error) if type(error) is ValueError else "Could not verify or install the Android handoff"
        parser.exit(1, f"{message}\n")
    print(f"Verified Android handoff SHA-256 {digest}")


if __name__ == "__main__":
    main()
