"""Exercise Apple signing tools with generated and read-only system fixtures.

No release credentials, store APIs, trust changes, or external dependencies are
used. PKCS12 autodetection is observed, not assumed to fail on every macOS
version. Certificate extraction reads an existing signed tool without signing it.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
import release


def observed_command(*args, cwd=None):
    try:
        return subprocess.run([str(arg) for arg in args], cwd=cwd, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=60)
    except subprocess.TimeoutExpired:
        raise ValueError("Generated PKCS12 fixture command timed out") from None
    except OSError:
        raise ValueError("Generated PKCS12 fixture command could not start") from None


def keychains():
    return shlex.split(release.command("security", "list-keychains", "-d", "user",
                                      signing_phase="keychains-read").decode())


def identity_matches(openssl, keychain, expected_der):
    certificates = release.command("security", "find-certificate", "-a", "-p", keychain,
                                   signing_phase="certificates-read")
    leaves = re.findall(rb"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", certificates, re.S)
    actual = [release.command(openssl, "x509", "-outform", "DER", data=pem) for pem in leaves]
    release.require(len(actual) == 1 and actual[0] == expected_der, "Generated certificate pin differs")
    # Without -v, matching identities include an untrusted self-signed fixture.
    # Never add trust just to make a synthetic identity resemble Apple Distribution.
    identities = release.command("security", "find-identity", "-p", "codesigning", keychain,
                                 signing_phase="identity-read").decode()
    pin = hashlib.sha1(expected_der).hexdigest().upper()
    release.require(re.search(r"\b" + pin + r'\s+"PasoFi ephemeral import fixture"', identities),
                    "Generated certificate/private-key identity is missing")


def check_import(openssl, private, p12, password, expected_der, original_keychains, typed):
    keychain = private / ("typed.keychain-db" if typed else "autodetect.keychain-db")
    keychain_password = secrets.token_urlsafe(32)
    created = False
    try:
        release.command("security", "create-keychain", "-p", keychain_password, keychain,
                        signing_phase="keychain-create")
        created = True
        release.command("security", "set-keychain-settings", "-lut", "300", keychain,
                        signing_phase="keychain-settings")
        release.command("security", "unlock-keychain", "-p", keychain_password, keychain,
                        signing_phase="keychain-unlock")
        if typed:
            # The exact production import helper, including its owned keychain and -T options.
            release.import_apple_identity(p12, keychain, password)
            exit_code = 0
        else:
            result = observed_command("security", "import", p12, "-k", keychain, "-P", password,
                                      "-T", "/usr/bin/codesign", "-T", "/usr/bin/security")
            exit_code = result.returncode
        if exit_code == 0:
            release.command("security", "set-key-partition-list", "-S", "apple-tool:,apple:", "-s",
                            "-k", keychain_password, keychain, signing_phase="key-access-configure")
            identity_matches(openssl, keychain, expected_der)
        return {"exitCode": exit_code, "identityMatched": exit_code == 0}
    finally:
        primary_failure = sys.exc_info()[0] is not None
        try:
            release.cleanup_apple_signing(None, keychain, original_keychains, created)
        except ValueError:
            if not primary_failure:
                raise
            print("Generated PKCS12 fixture cleanup failed; primary error preserved.", file=sys.stderr)


def check_certificate_extraction(openssl, private):
    # Read a certificate-bearing system signature; never modify or sign system files.
    target = Path("/usr/bin/codesign")
    release.command("codesign", "--verify", "--deep", "--strict", target, signing_phase="signature-verify")
    baseline, split, attached = (private / name for name in ("baseline certs", "split certs", "attached certs"))
    for directory in (baseline, split, attached):
        directory.mkdir()
    # Apple's documented no-prefix form is an independent control for the leaf bytes.
    release.command("codesign", "-d", "--extract-certificates", target, cwd=baseline, signing_phase="signer-extract")
    control = baseline / "codesign0"
    release.require(control.is_file(), "System fixture does not have a certificate-bearing signature")
    release.command(openssl, "x509", "-inform", "DER", "-in", control, "-noout")
    old_prefix = split / "signer"
    old = observed_command("codesign", "-d", "--extract-certificates", old_prefix, target, cwd=split)
    old_created_leaf = (split / "signer0").exists()
    print("CODESIGN_SPLIT_PREFIX " + json.dumps({"exitCode": old.returncode,
                                                 "requestedLeafCreated": old_created_leaf}, sort_keys=True), flush=True)
    release.require(old.returncode != 0 and not old_created_leaf, "Split-prefix fixture did not expose the operand defect")
    release.extract_apple_certificates(target, attached / "signer")
    leaf = attached / "signer0"
    release.require(leaf.is_file(), "Attached-prefix fixture did not create the requested leaf")
    release.command(openssl, "x509", "-inform", "DER", "-in", leaf, "-noout")
    release.require(leaf.read_bytes() == control.read_bytes(), "Extracted leaf differs from the no-prefix control")
    print('CODESIGN_ATTACHED_PREFIX {"exitCode": 0, "leafMatchesControl": true, "validDer": true}', flush=True)


def main():
    release.require(sys.platform == "darwin" and os.environ.get("CI", "").lower() in {"1", "true"},
                    "Generated PKCS12 fixture requires macOS CI")
    release.require(not any(os.environ.get(name) for names in release.SECRET_NAMES.values() for name in names),
                    "Generated PKCS12 fixture refuses release credentials")
    prefix = release.command("brew", "--prefix", "openssl@3").decode().strip()
    openssl = Path(prefix) / "bin/openssl"
    release.require(openssl.is_file() and release.command(openssl, "version").startswith(b"OpenSSL 3."),
                    "Generated PKCS12 fixture requires the runner's existing OpenSSL 3")
    original_keychains = keychains()
    old_umask = os.umask(0o077)
    try:
        with tempfile.TemporaryDirectory(prefix="pasofi-pkcs12-fixture-") as directory:
            private = Path(directory)
            key, cert, p12 = private / "key.pem", private / "cert.pem", private / "identity.p12"
            password = secrets.token_urlsafe(32)
            password_file = private / "password.txt"
            password_file.write_text(password)
            release.command(openssl, "req", "-x509", "-newkey", "rsa:2048", "-noenc", "-sha256", "-days", "1",
                            "-subj", "/CN=PasoFi ephemeral import fixture", "-addext", "keyUsage=critical,digitalSignature",
                            "-addext", "basicConstraints=critical,CA:FALSE",
                            "-addext", "extendedKeyUsage=codeSigning", "-keyout", key, "-out", cert)
            release.command(openssl, "pkcs12", "-export", "-in", cert, "-inkey", key, "-out", p12,
                            "-passout", "file:" + str(password_file), "-keypbe", "AES-256-CBC",
                            "-certpbe", "AES-256-CBC", "-macalg", "sha256", "-iter", "20000")
            metadata = observed_command(openssl, "pkcs12", "-info", "-noout", "-in", p12,
                                        "-passin", "file:" + str(password_file))
            details = metadata.stdout + metadata.stderr
            release.require(metadata.returncode == 0
                            and details.count(b"PBES2, PBKDF2, AES-256-CBC") == 2
                            and details.count(b"PRF hmacWithSHA256") == 2
                            and b"MAC: sha256, Iteration 20000" in details,
                            "Generated PKCS12 fixture encoding differs")
            expected_der = release.command(openssl, "x509", "-in", cert, "-outform", "DER")
            autodetect = check_import(openssl, private, p12, password, expected_der, original_keychains, False)
            print("PKCS12_AUTODETECT_IMPORT " + json.dumps(autodetect, sort_keys=True), flush=True)
            typed = check_import(openssl, private, p12, password, expected_der, original_keychains, True)
            print("PKCS12_TYPED_IMPORT " + json.dumps(typed, sort_keys=True), flush=True)
            check_certificate_extraction(openssl, private)
            release.require(keychains() == original_keychains
                            and not list(private.glob("*.keychain*")), "Generated keychain cleanup differs")
        release.require(not private.exists(), "Generated identity cleanup differs")
        print("PKCS12_FIXTURE_CLEANUP_CONFIRMED", flush=True)
        print("CODESIGN_CERTIFICATE_FIXTURE_CLEANUP_CONFIRMED", flush=True)
    finally:
        os.umask(old_umask)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        message = str(error) if isinstance(error, ValueError) else "Generated PKCS12 fixture stopped"
        print("PKCS12 fixture failed: " + message, file=sys.stderr)
        sys.exit(1)
