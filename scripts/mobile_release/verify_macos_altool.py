"""Inspect the signing runner's upload tool without credentials or provider calls.

Only fixed capability booleans and synthetic-key proof results are printed. The
existing explicit --p8-file-path requirement remains; no search-path fallback is
selected here. When advertised, local JWT generation is run with network access
denied and its signature is verified against a newly generated disposable key.
"""
import base64
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
import release
import upload

CAPABILITIES = {
    "explicitP8Path": b"--p8-file-path",
    "apiKeyPath": b"--apiKeyPath",
    "privateKeysDirectory": b"API_PRIVATE_KEYS_DIR",
    "apiKey": b"--apiKey",
    "apiIssuer": b"--apiIssuer",
    "canonicalApiKey": b"--api-key",
    "canonicalApiIssuer": b"--api-issuer",
    "generateJwt": b"--generate-jwt",
    "validateApp": b"--validate-app",
    "uploadApp": b"--upload-app",
    "uploadPackage": b"--upload-package",
    "verbose": b"--verbose",
}
NO_NETWORK = "(version 1) (allow default) (deny network*)"
SYNTHETIC_ISSUER = "00000000-0000-4000-8000-000000000001"


def capabilities(output):
    return {name: bool(re.search(rb"(?<![A-Za-z0-9_-])" + re.escape(flag)
                                + rb"(?![A-Za-z0-9_-])", output))
            for name, flag in CAPABILITIES.items()}


def public_jwt_help(streams):
    # This is only credential-free --help output, never output from the JWT command.
    lines = b"\n".join(streams).decode(errors="replace").splitlines()
    selected = []
    truncated = False
    for flag in ("--generate-jwt", "--api-key", "--api-issuer", "--p8-file-path"):
        matches = [i for i, line in enumerate(lines) if flag in line][:2]
        for index in matches:
            for line in lines[max(0, index - 1):index + 4]:
                if line not in selected:
                    truncated = truncated or len(line) > 300
                    selected.append(line[:300])
    excerpt = "\n".join(selected)
    return {"excerpt": excerpt[:4096], "truncated": truncated or len(excerpt) > 4096}


def failure_reason(result):
    """Finite classifications only; never expose generated keys, tokens or paths."""
    if result.returncode == 0:
        return "none"
    output = ((result.stdout or b"") + b"\n" + (result.stderr or b"")).lower()
    if b"sandbox_apply" in output:
        return "sandbox-not-applied"
    if b"sandbox-exec:" in output and any(value in output for value in (b"execvp", b"no such file", b"invalid profile")):
        return "sandbox-launch-failed"
    if any(value in output for value in (b"unknown argument", b"unknown option", b"unrecognized argument", b"unrecognized option")):
        return "unsupported-option"
    if any(value in output for value in (b"missing required", b"required argument", b"requires an argument", b"required option")):
        return "missing-option"
    if b"private key" in output and any(value in output for value in (b"invalid", b"cannot", b"could not", b"failed", b"unable")):
        return "key-read-or-parse"
    if b"network" in output and any(value in output for value in (b"denied", b"not permitted", b"permission")):
        return "network-denied"
    return "unclassified"


def synthetic_failure_excerpt(result, private, key_id, generated_key_pem):
    """Only the disposable-key fixture may expose this redacted failure excerpt."""
    stream = "stderr" if result.stderr else "stdout"
    raw = (result.stderr if result.stderr else result.stdout) or b""
    release.require(len(raw) <= 256 * 1024, "Synthetic altool failure output exceeds bounds")
    text = raw.decode(errors="replace")
    body_lines = [line.strip() for line in generated_key_pem.splitlines() if line and not line.startswith("-----")]
    sensitive = {generated_key_pem, generated_key_pem.replace("\n", "\\n"), "".join(body_lines),
                 *body_lines, str(private), str(private.resolve()), key_id, SYNTHETIC_ISSUER}
    for value in sorted(filter(None, sensitive), key=len, reverse=True):
        text = text.replace(value, "<redacted-fixture-value>")
    text = re.sub(r"-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)",
                  "<redacted-private-key>", text, flags=re.S)
    text = re.sub(r"eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "<redacted-jwt>", text)
    text = re.sub(r"[A-Za-z0-9+/=_-]{48,}", "<redacted-data>", text)
    text = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", text)
    text = "".join(char if char.isprintable() or char in "\n\t" else " " for char in text)
    if "Defaults.properties" in text:
        # Prefer the actual bootstrap error over a verbose startup banner.
        text = text[text.rfind("\n", 0, text.index("Defaults.properties")) + 1:]
    return {"stream": stream, "excerpt": text[:2048], "truncated": len(text) > 2048}


def resource_context(private, sandbox, env):
    located = release.command("xcrun", "--find", "altool", env=env, timeout=30).decode().strip()
    tool = Path(located)
    release.require(tool.is_absolute() and tool.is_file(), "Installed altool path is not a file")
    resolved = tool.resolve()
    with resolved.open("rb") as stream:
        magic = stream.read(4)
    kind = "script" if magic.startswith(b"#!") else "mach-o" if magic in {
        b"\xcf\xfa\xed\xfe", b"\xfe\xed\xfa\xcf", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca",
    } else "other"
    candidates = [("fixture-cwd", private / "Defaults.properties")]
    for index, parent in enumerate(list(resolved.parents)[:6]):
        candidates.extend([(f"tool-parent-{index}", parent / "Defaults.properties"),
                           (f"tool-resources-{index}", parent / "Resources" / "Defaults.properties")])
    candidates.extend([
        ("macos-transporter-cache", Path.home() / "Library/Caches/com.apple.amp.itmstransporter/Defaults.properties"),
        ("legacy-transporter-cache", Path.home() / ".itmstransporter/Defaults.properties"),
    ])
    resources = []
    for label, path in candidates:
        exists = path.is_file()
        sandbox_readable = None
        if exists:
            checked = subprocess.run([*sandbox, "/bin/test", "-r", str(path)], cwd=private, env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
            release.require(checked.returncode in {0, 1}, "Resource readability control failed")
            sandbox_readable = checked.returncode == 0
        resources.append({"location": label, "exists": exists,
                          "readable": os.access(path, os.R_OK) if exists else False,
                          "sandboxReadable": sandbox_readable})
    system_path = str(resolved).startswith(("/Applications/", "/Library/Developer/"))
    return {"toolPath": str(resolved)[:400] if system_path else "<non-system-tool-path>",
            "toolKind": kind, "toolBytes": resolved.stat().st_size,
            "cwdKind": "owned-generated-fixture", "cwdMode": oct(private.stat().st_mode & 0o777),
            "resources": resources}


def jwt_signature(output, key_id):
    """Accept one bounded ES256 token; never return its claims in diagnostics."""
    tokens = set(re.findall(rb"(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])", output))
    release.require(len(tokens) == 1, "Synthetic altool JWT is missing or ambiguous")
    token = tokens.pop()
    release.require(len(token) <= 8192, "Synthetic altool JWT exceeds bounds")
    encoded_header, encoded_claims, encoded_signature = token.split(b".")
    try:
        def decode(value):
            return base64.b64decode(value + b"=" * (-len(value) % 4), altchars=b"-_", validate=True)
        header, claims = (json.loads(decode(value)) for value in (encoded_header, encoded_claims))
        signature = decode(encoded_signature)
    except (ValueError, UnicodeError):
        raise ValueError("Synthetic altool JWT encoding differs") from None
    release.require(isinstance(header, dict) and header.get("alg") == "ES256" and header.get("kid") == key_id
                    and isinstance(claims, dict) and claims.get("iss") == SYNTHETIC_ISSUER
                    and claims.get("aud") == "appstoreconnect-v1" and len(signature) == 64,
                    "Synthetic altool JWT identity differs")
    integers = []
    for part in (signature[:32], signature[32:]):
        value = part.lstrip(b"\0") or b"\0"
        if value[0] & 0x80:
            value = b"\0" + value
        integers.append(b"\x02" + bytes([len(value)]) + value)
    payload = b"".join(integers)
    return encoded_header + b"." + encoded_claims, b"\x30" + bytes([len(payload)]) + payload


def prove_key_selection(private, *, verbose=False):
    key_id = secrets.token_hex(5).upper()
    key = private / ("AuthKey_" + key_id + ".p8")
    public_key, signature_file = private / "public.pem", private / "signature.der"
    release.command("openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", key)
    key.chmod(0o600)
    release.command("openssl", "pkey", "-in", key, "-pubout", "-out", public_key)
    release.require(Path("/usr/bin/sandbox-exec").is_file(), "Offline altool fixture requires network denial")
    env = release.public_environment()
    env.pop("API_PRIVATE_KEYS_DIR", None)
    sandbox = ["/usr/bin/sandbox-exec", "-p", NO_NETWORK]
    try:
        control = subprocess.run([*sandbox, "/usr/bin/true"], cwd=private, env=env,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
        print("ALTOOL_NETWORK_DENIAL_CONTROL " + json.dumps({"exitCode": control.returncode,
                                                             "failureReason": failure_reason(control)}, sort_keys=True), flush=True)
        release.require(control.returncode == 0, "Offline altool network sandbox control failed")
        print("ALTOOL_RESOURCE_CONTEXT " + json.dumps(resource_context(private, sandbox, env), sort_keys=True), flush=True)
        result = subprocess.run([
            *sandbox, "xcrun", "altool", "--generate-jwt",
            "--apiKey", key_id, "--apiIssuer", SYNTHETIC_ISSUER, "--p8-file-path", str(key),
            *(["--verbose"] if verbose else []),
        ], cwd=private, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60)
    except subprocess.TimeoutExpired:
        raise ValueError("Offline synthetic altool JWT command timed out") from None
    except OSError:
        raise ValueError("Offline synthetic altool JWT command could not start") from None
    print("ALTOOL_SYNTHETIC_JWT_COMMAND " + json.dumps({"exitCode": result.returncode,
                                                        "networkDenied": True,
                                                        "verbose": verbose,
                                                        "failureReason": failure_reason(result)}, sort_keys=True), flush=True)
    if result.returncode != 0:
        print("ALTOOL_SYNTHETIC_FAILURE " + json.dumps(
            synthetic_failure_excerpt(result, private, key_id, key.read_text()), sort_keys=True), flush=True)
    release.require(result.returncode == 0, "Offline synthetic altool JWT command failed")
    output = (result.stdout or b"") + b"\n" + (result.stderr or b"")
    release.require(len(output) <= 256 * 1024, "Offline synthetic altool JWT output exceeds bounds")
    unsigned, signature = jwt_signature(output, key_id)
    signature_file.write_bytes(signature)
    release.command("openssl", "dgst", "-sha256", "-verify", public_key, "-signature", signature_file,
                    data=unsigned)
    print('ALTOOL_SYNTHETIC_KEY_SELECTION {"exercised": true, "signatureVerified": true}', flush=True)


def main():
    release.require(sys.platform == "darwin" and os.environ.get("CI") in {"1", "true"},
                    "Altool fixture requires macOS CI")
    credential_names = set(sum((list(values) for values in release.SECRET_NAMES.values()), []))
    credential_names.update(release.EPHEMERAL_CREDENTIAL_NAMES)
    credential_names.add("GITHUB_TOKEN")
    release.require(not any(os.environ.get(name) for name in credential_names),
                    "Altool fixture refuses release credentials")
    streams = upload.altool_help()
    for label, stream in zip(("STDOUT", "STDERR"), streams):
        print("ALTOOL_HELP_" + label + " " + json.dumps(capabilities(stream), sort_keys=True), flush=True)
    print("ALTOOL_PUBLIC_JWT_HELP " + json.dumps(public_jwt_help(streams), sort_keys=True), flush=True)
    combined = capabilities(b"\n".join(streams))
    if not all(combined[name] for name in ("explicitP8Path", "apiKey", "apiIssuer", "generateJwt")):
        print('ALTOOL_SYNTHETIC_KEY_SELECTION {"exercised": false, "reason": "required-options-not-advertised"}', flush=True)
    upload.require_altool_key_path(streams)
    if combined["generateJwt"]:
        release.require(combined["apiKey"] and combined["apiIssuer"], "Offline altool JWT authentication options missing")
        old_umask = os.umask(0o077)
        private = None
        try:
            with tempfile.TemporaryDirectory(prefix="pasofi-altool-fixture-") as directory:
                private = Path(directory)
                prove_key_selection(private, verbose=combined["verbose"])
            release.require(not private.exists(), "Synthetic altool key cleanup differs")
        finally:
            os.umask(old_umask)
            if private is not None and not private.exists():
                print("ALTOOL_SYNTHETIC_KEY_CLEANUP_CONFIRMED", flush=True)
    print("ALTOOL_EXPLICIT_KEY_PATH_ADVERTISED", flush=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        message = str(error) if isinstance(error, ValueError) else "Altool fixture stopped"
        print("Altool fixture failed: " + message, file=sys.stderr)
        sys.exit(1)
