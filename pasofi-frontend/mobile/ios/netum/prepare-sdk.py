#!/usr/bin/env python3
"""Prepare two verified NETUM SDK files in an opt-in device build directory."""

import argparse
import hashlib
import io
import sys
import tempfile
from pathlib import Path
from zipfile import BadZipFile, ZipFile


ARCHIVE_SIZE = 13_786_013
ARCHIVE_SHA256 = "249252b0cef59f03b077c55ff566ed51ec26e5b357e9711f85fd7b734fabaa03"
SDK_FILES = {
    "PrinterSDK.h": "33397b03d7630a182be44c09ad18232d3ebc2ea3774229deb1f537f58a9d24a5",
    "libPrinterSDK.a": "14791f1847fc1715b286536531e6ced9d49da2d73d3c43f76ffc00004d332242",
}
CHECKOUT = Path(__file__).resolve().parents[4]


def load_sdk(archive_path: Path) -> dict[str, bytes]:
    if not archive_path.is_file():
        raise ValueError("Select the official NETUM iOS SDK ZIP file.")
    with archive_path.open("rb") as source:
        archive_data = source.read(ARCHIVE_SIZE + 1)
    if len(archive_data) != ARCHIVE_SIZE or hashlib.sha256(archive_data).hexdigest() != ARCHIVE_SHA256:
        raise ValueError("The NETUM SDK ZIP must match the verified version 201 download.")

    files = {}
    with ZipFile(io.BytesIO(archive_data)) as archive:
        for name, expected_digest in SDK_FILES.items():
            data = archive.read(f"PrinterSDK/{name}")
            if hashlib.sha256(data).hexdigest() != expected_digest:
                raise ValueError(f"The NETUM SDK archive has an unexpected {name}.")
            files[name] = data
    return files


def matches_sdk(directory: Path, files: dict[str, bytes]) -> bool:
    if not directory.is_dir() or directory.is_symlink() or {entry.name for entry in directory.iterdir()} != set(files):
        return False
    for name, data in files.items():
        entry = directory / name
        if entry.is_symlink() or not entry.is_file() or entry.stat().st_size != len(data) or entry.read_bytes() != data:
            return False
    return True


def verify_prepared_sdk(directory: Path) -> None:
    if directory.is_symlink() or not directory.is_dir() or directory.resolve().is_relative_to(CHECKOUT):
        raise ValueError("Select the prepared NETUM SDK directory outside the checkout.")
    if {entry.name for entry in directory.iterdir()} != set(SDK_FILES):
        raise ValueError("The prepared NETUM SDK files are incomplete.")
    for name, digest in SDK_FILES.items():
        file = directory / name
        if (file.is_symlink() or not file.is_file() or file.stat().st_size > ARCHIVE_SIZE
                or hashlib.sha256(file.read_bytes()).hexdigest() != digest):
            raise ValueError(f"The prepared NETUM SDK has an unexpected {name}.")


def prepare_sdk(archive: Path, requested_output: Path) -> None:
    if requested_output.is_symlink():
        raise ValueError("Select a direct build directory for the NETUM SDK.")
    output = requested_output.resolve()
    if output.is_relative_to(CHECKOUT):
        raise ValueError("Keep the NETUM SDK build directory outside the PasoFi checkout.")
    files = load_sdk(archive)
    if output.exists():
        if matches_sdk(output, files):
            return
        raise ValueError("The NETUM SDK build directory already exists with different contents.")

    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="pasofi-netum-", dir=output.parent) as temp:
        staging = Path(temp) / "sdk"
        staging.mkdir(mode=0o700)
        for name, data in files.items():
            (staging / name).write_bytes(data)
        try:
            staging.rename(output)
        except OSError:
            if not matches_sdk(output, files):
                raise


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, help="Approved, downloaded NETUM iOS SDK version 201 ZIP")
    parser.add_argument("--output", type=Path, help="Device build directory outside the checkout")
    parser.add_argument("--verify-prepared", type=Path, help="Verify an existing prepared device build directory")
    args = parser.parse_args()
    try:
        if args.verify_prepared and not (args.archive or args.output):
            verify_prepared_sdk(args.verify_prepared.expanduser())
        elif args.archive and args.output and not args.verify_prepared:
            prepare_sdk(args.archive.expanduser(), args.output.expanduser())
        else:
            parser.error("Use --archive with --output, or use --verify-prepared.")
    except (OSError, ValueError, BadZipFile, KeyError) as error:
        print(f"NETUM SDK preparation failed: {error}", file=sys.stderr)
        return 1
    print("Verified NETUM device SDK prepared.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
