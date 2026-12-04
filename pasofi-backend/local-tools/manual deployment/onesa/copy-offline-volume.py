#!/usr/bin/env python3
"""Copy the stopped PasoFi PG17 data directory to a new local Docker volume. Never starts PostgreSQL."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

SOURCE = "pamofi-onesa-production-database"
TARGET = "pasofi-onesa-production-database"
PROJECTS = {"pamofi-production", "pasofi-production"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def command(args, timeout=120):
    # Never emit Docker inspect/config or raw child diagnostics.
    result = subprocess.run(
        args,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=timeout,
        check=False,
    )
    require(result.returncode == 0, "Command failed: " + args[0] + " " + args[1] + ".")
    return result.stdout.decode()


def docker(*args):
    return command(["docker", *args])


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def persist(path, state):
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".copy-record-")
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(state, stream, sort_keys=True, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, path)
        sync_dir(path.parent)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


@contextmanager
def journal_lock(directory):
    require(
        directory.is_absolute()
        and directory.resolve() == directory
        and directory.is_dir(),
        "Use a pre-created root-owned private journal directory.",
    )
    mode = directory.stat()
    require(
        mode.st_uid == os.geteuid() and stat.S_IMODE(mode.st_mode) == 0o700,
        "Journal directory must be owned privately by this operator (0700).",
    )
    fd = os.open(
        directory / "volume-copy.lock", os.O_NOFOLLOW | os.O_CREAT | os.O_RDWR, 0o600
    )
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def volume(name):
    value = json.loads(docker("volume", "inspect", name))[0]
    require(
        value["Name"] == name
        and value.get("Driver") == "local"
        and value.get("Scope") == "local"
        and not value.get("Options"),
        "Expected the named local Docker volume with the default local storage driver.",
    )
    path = Path(value["Mountpoint"])
    require(
        path.resolve() == path
        and path.is_dir()
        and path.name == "_data"
        and path.parent.name == name,
        "Unexpected local volume mountpoint.",
    )
    return path, value.get("Labels") or {}


def attachment_guard(volumes):
    # Include stopped containers: an external tool must not be able to restart an
    # old database, worker, or NAS/accounting listener during or after the copy.
    ids = docker("ps", "-aq", "--no-trunc").splitlines()
    for i in range(0, len(ids), 32):
        rows = docker(
            "inspect",
            "--type=container",
            "--format",
            '{{json .Mounts}}\t{{with .Config.Labels}}{{index . "com.docker.compose.project"}}{{end}}',
            *ids[i : i + 32],
        ).splitlines()
        require(
            len(rows) == len(ids[i : i + 32]),
            "Docker inventory changed during the fencing check.",
        )
        for row in rows:
            value, _, project = row.partition("\t")
            require(
                project not in PROJECTS,
                "Production project still has a restartable container. Complete the documented drain and removal first.",
            )
            for m in json.loads(value) or []:
                require(
                    m.get("Name") not in volumes,
                    "An existing container can still attach the source or destination volume.",
                )
                if m.get("Type") == "bind" and m.get("Source"):
                    bind = Path(m["Source"]).resolve()
                    require(
                        not any(
                            bind == p or bind in p.parents or p in bind.parents
                            for p in volumes.values()
                        ),
                        "Another container has a bind mount crossing the protected data volume.",
                    )


def pg_control(name, image, expected_id):
    output = docker(
        "run",
        "--rm",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--user",
        "postgres",
        "--env",
        "LC_ALL=C",
        "--mount",
        "type=volume,source=" + name + ",target=/volume,readonly,volume-nocopy",
        "--entrypoint",
        "pg_controldata",
        image,
        "/volume/pgdata",
    )
    values = {
        k.strip(): v.strip()
        for line in output.splitlines()
        if ":" in line
        for k, v in [line.split(":", 1)]
    }
    require(
        values.get("Database system identifier") == expected_id
        and values.get("Database cluster state") == "shut down",
        "Offline PostgreSQL control record does not show the retained primary cluster in clean shutdown.",
    )
    lsn = values.get("Latest checkpoint location", "")
    timeline = values.get("Latest checkpoint's TimeLineID", "")
    require(
        re.fullmatch("[0-9A-F]+/[0-9A-F]+", lsn) and timeline.isdigit(),
        "Offline checkpoint LSN or timeline unavailable.",
    )
    return {"system_id": expected_id, "checkpoint_lsn": lsn, "timeline": timeline}


def no_mounts_below(directory):
    # st_dev alone does not distinguish bind mounts on the same filesystem.
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        target = Path(
            re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), line.split()[4])
        )
        require(
            target != directory and directory not in target.parents,
            "Nested mount in data tree; it cannot be copied or removed safely.",
        )


def tree_identity(root):
    # Stream all regular files, name/order, permissions, owners, nanosecond mtime,
    # extended attributes (including ACLs) and in-tree hard-link relationships.
    digest = hashlib.sha256()
    files = 0
    size = 0
    inodes = {}
    links = {}
    root_dev = root.stat().st_dev

    def add(data):
        digest.update(len(data).to_bytes(8, "big"))
        digest.update(data)

    def walk(path):
        nonlocal files, size
        info = path.lstat()
        require(
            info.st_dev == root_dev
            and (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)),
            "Data contains an external mount, symlink or special file; a separate storage plan is required.",
        )
        relative = os.fsencode(path.relative_to(root))
        add(relative)
        add(str((info.st_mode, info.st_uid, info.st_gid, info.st_mtime_ns)).encode())
        attrs = sorted(os.listxattr(path, follow_symlinks=False))
        add(str(len(attrs)).encode())
        for key in attrs:
            add(os.fsencode(key))
            add(os.getxattr(path, key, follow_symlinks=False))
        if stat.S_ISDIR(info.st_mode):
            for child in sorted(path.iterdir(), key=lambda f: os.fsencode(f.name)):
                walk(child)
        else:
            files += 1
            size += info.st_size
            key = (info.st_dev, info.st_ino)
            if info.st_nlink > 1:
                first = inodes.setdefault(key, relative)
                links[key] = (links.get(key, (0, 0))[0] + 1, info.st_nlink)
                add(first)
            else:
                add(b"")
            content = hashlib.sha256()
            with path.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    content.update(block)
            add(content.digest())

    walk(root)
    require(
        all(found == actual for found, actual in links.values()),
        "Hard link outside the protected data directory.",
    )
    return {"sha256": digest.hexdigest(), "files": files, "logical_bytes": size}


def copy_tree(source, target, record, path, observe, control):
    require(
        {p.name for p in source.iterdir()} == {"pgdata"}
        and (source / "pgdata").is_dir()
        and not (source / "pgdata").is_symlink(),
        "Unexpected source layout. Preserve every additional volume entry before migrating.",
    )
    require(
        not (source / "pgdata/postmaster.pid").exists()
        and (source / "pgdata/PG_VERSION").read_text().strip() == "17",
        "Expected offline PG17 primary without postmaster.pid.",
    )
    stage = target / (".pasofi-copy-" + record["operation"])
    pg = target / "pgdata"
    require(
        {p.name for p in target.iterdir()} <= {stage.name, "pgdata"},
        "Destination has unowned content; it will not be overwritten.",
    )
    no_mounts_below(source / "pgdata")
    no_mounts_below(target / "pgdata")
    no_mounts_below(stage)
    observe()
    state = control(SOURCE)
    fingerprint = tree_identity(source / "pgdata")
    if "control" in record:
        require(
            record["control"] == state and record["source_tree"] == fingerprint,
            "Source changed since this migration was staged. Do not reuse this record.",
        )
    else:
        record.update(control=state, source_tree=fingerprint)
        persist(path, record)
    if os.path.lexists(pg):
        require(
            record["phase"] in ("ready_to_publish", "verified") and not stage.exists(),
            "Refusing to overwrite an existing destination data directory.",
        )
    else:
        require(
            record["phase"] != "verified", "Previously verified destination is missing."
        )
        if os.path.lexists(stage):
            require(
                not stage.is_symlink()
                and stage.is_dir()
                and stage.stat().st_uid
                in (0, os.geteuid(), (source / "pgdata").stat().st_uid),
                "Unowned partial copy must be inspected.",
            )
            shutil.rmtree(stage)
        require(
            shutil.disk_usage(target).free
            >= fingerprint["logical_bytes"] + 256 * 1024 * 1024,
            "Insufficient free space for the copy and verification margin.",
        )
        observe()
        command(
            [
                "cp",
                "--archive",
                "--preserve=all",
                "--one-file-system",
                "--sparse=always",
                "--reflink=auto",
                "--",
                str(source / "pgdata"),
                str(stage),
            ],
            timeout=4 * 3600,
        )
        no_mounts_below(stage)
        require(
            tree_identity(stage) == fingerprint,
            "Copied files or metadata differ. Destination remains unpublished.",
        )
        observe()
        require(
            control(SOURCE) == state
            and tree_identity(source / "pgdata") == fingerprint,
            "Source changed while copying; destination remains unpublished.",
        )
        # Persist intent before atomic publish; an interruption after rename can
        # retry verification without re-copying or overwriting any target data.
        record["phase"] = "ready_to_publish"
        persist(path, record)
        command(["sync", "-f", str(stage)])
        os.rename(stage, pg)
        sync_dir(target)
    observe()
    require(
        tree_identity(pg) == fingerprint and control(TARGET) == state,
        "Destination checkpoint or tree differs. Do not start it.",
    )
    observe()
    record["phase"] = "verified"
    persist(path, record)


def protect_journal_location(directory, volume_paths):
    directory = directory.resolve()
    for volume_root in volume_paths:
        require(
            directory != volume_root
            and volume_root not in directory.parents
            and directory not in volume_root.parents,
            "Place the independent journal outside Docker volume storage.",
        )


def run(directory, image, expected):
    require(
        os.geteuid() == 0,
        "Review and run as a host administrator during the approved maintenance window.",
    )
    require(
        re.fullmatch("sha256:[0-9a-f]{64}", image)
        and re.fullmatch("[0-9]{10,20}", expected),
        "Use the immutable pre-drain PostgreSQL image ID and independently retained system ID.",
    )
    source, _ = volume(SOURCE)
    anticipated_target = source.parent.parent / TARGET / "_data"
    protect_journal_location(directory, (source, anticipated_target))
    with journal_lock(directory):
        journal = directory / "volume-copy.json"
        names = docker("volume", "ls", "--format", "{{.Name}}").splitlines()
        if journal.exists():
            require(
                journal.is_file() and not journal.is_symlink(),
                "Invalid migration journal.",
            )
            record = json.loads(journal.read_text())
            require(
                record["image"] == image
                and record["expected_id"] == expected
                and record["source"] == SOURCE
                and record["target"] == TARGET
                and re.fullmatch("[a-f0-9]{32}", record["operation"]),
                "Existing journal belongs to another operation.",
            )
        else:
            require(
                TARGET not in names,
                "Target volume already exists without this journal. Refusing adoption.",
            )
            record = {
                "operation": secrets.token_hex(16),
                "image": image,
                "expected_id": expected,
                "source": SOURCE,
                "target": TARGET,
                "phase": "created",
            }
            persist(journal, record)
        attachment_guard({SOURCE: source, TARGET: anticipated_target})
        control = lambda name: pg_control(name, image, expected)
        control(SOURCE)
        if TARGET not in names:
            require(
                record["phase"] == "created",
                "Lost destination volume; preserve evidence before recovery.",
            )
            docker(
                "volume",
                "create",
                "--driver",
                "local",
                "--label",
                "pasofi.volume-copy=" + record["operation"],
                "--label",
                "eu.onesa.product=pasofi",
                TARGET,
            )
        target, labels = volume(TARGET)
        require(
            labels.get("pasofi.volume-copy") == record["operation"]
            and not os.path.samefile(source, target),
            "Destination identity differs from journal.",
        )
        copy_tree(
            source,
            target,
            record,
            journal,
            lambda: attachment_guard({SOURCE: source, TARGET: target}),
            control,
        )
        print(
            json.dumps(
                {
                    "phase": record["phase"],
                    "control": record["control"],
                    "source_tree": record["source_tree"],
                    "source": SOURCE,
                    "target": TARGET,
                },
                indent=2,
            )
        )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--journal-dir", required=True, type=Path)
    cli.add_argument("--postgres-image-id", required=True)
    cli.add_argument("--retained-cluster-id", required=True)
    opts = cli.parse_args()
    try:
        run(opts.journal_dir, opts.postgres_image_id, opts.retained_cluster_id)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as err:
        sys.exit(
            str(err)
            if isinstance(err, ValueError)
            else "Volume copy stopped. Inspect the private journal before retrying."
        )
