#!/usr/bin/env python3
"""Rename the incumbent PasoFi health scheduler on the authorized host."""

import argparse
import fcntl
import os
from pathlib import Path
import stat
import subprocess
import tempfile


OLD_SERVICE = "pamofi-health.service"
OLD_TIMER = "pamofi-health.timer"
NEW_SERVICE = "pasofi-health.service"
NEW_TIMER = "pasofi-health.timer"
CHECKER = "/usr/local/sbin/pamofi-health-check"
SENDER = "/usr/local/sbin/pamofi-send-alert"
LABEL_DROP_IN = "80-onesa-product-label.conf"
LEGACY_LABELS = {OLD_SERVICE: "pasofi health service", OLD_TIMER: "pasofi health timer"}

OLD_STAMP = '''stamp="$state/$(printf '%s' "$unit" | sha256sum | cut -d' ' -f1)"'''
HEALTH_STAMP = '''alert_key="$unit"
[[ "$unit" != pasofi-health.service ]] || alert_key=pamofi-health.service
stamp="$state/$(printf '%s' "$alert_key" | sha256sum | cut -d' ' -f1)"'''


def canonicalize_once(text, previous, current):
    previous_count = text.count(previous)
    if previous_count + text.count(current) != 1:
        raise ValueError("An installed alert definition differs from the reviewed form")
    return text.replace(previous, current, 1) if previous_count else text


def with_unit_description(text, description):
    if description is None:
        return text.replace("Description=pasofi ", "Description=PasoFi ", 1)
    section = ""
    lines = text.splitlines(keepends=True)
    descriptions = []
    for index, line in enumerate(lines):
        field = line.strip()
        if field.startswith("[") and field.endswith("]"):
            section = field
        if section == "[Unit]" and field.startswith("Description="):
            descriptions.append(index)
    if len(descriptions) != 1:
        raise ValueError("The installed unit description differs from the reviewed form")
    lines[descriptions[0]] = f"Description={description}\n"
    return "".join(lines)


def render(service, timer, sender, service_description=None, timer_description=None):
    for line in (f"ExecStart={CHECKER}", "OnFailure=pamofi-alert@%n.service"):
        if service.splitlines().count(line) != 1:
            raise ValueError("The installed health service changed")
    if [line for line in timer.splitlines() if line.startswith("Unit=")] != [f"Unit={OLD_SERVICE}"]:
        raise ValueError("The installed timer does not name the reviewed health service")
    new_units = {
        NEW_SERVICE: with_unit_description(service, service_description),
        NEW_TIMER: with_unit_description(timer, timer_description)
        .replace(f"Unit={OLD_SERVICE}", f"Unit={NEW_SERVICE}", 1),
    }
    sender = canonicalize_once(sender, OLD_STAMP, HEALTH_STAMP)
    sender = canonicalize_once(sender, "--title 'pasofi operational alert'", "--title 'PasoFi operational alert'")
    sender = canonicalize_once(sender, '--body "pasofi service ', '--body "PasoFi service ')
    return new_units, sender


def run(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, text=True, timeout=160).stdout


def read_owned(path):
    meta = path.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid() or meta.st_mode & 0o022:
        raise ValueError("Untrusted installed alert file")
    return path.read_text(), stat.S_IMODE(meta.st_mode)


def read_label_override(unit_dir, unit, drop_ins):
    if drop_ins == "":
        return None
    path = unit_dir / f"{unit}.d" / LABEL_DROP_IN
    if drop_ins != str(path):
        raise ValueError("An incumbent unit has unreviewed drop-ins")
    directory = path.parent.lstat()
    if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid() or directory.st_mode & 0o022:
        raise ValueError("Untrusted installed alert drop-in directory")
    text, _ = read_owned(path)
    fields = [line.strip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith(("#", ";"))]
    label = LEGACY_LABELS[unit]
    if fields != ["[Unit]", f"Description={label}"]:
        raise ValueError("The reviewed drop-in must contain only a PasoFi unit description")
    return "PasoFi " + label.removeprefix("pasofi ")


def write_atomic(path, text, mode):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as file:
        candidate = Path(file.name)
        try:
            file.write(text)
            file.flush()
            os.fchmod(file.fileno(), mode)
            os.fsync(file.fileno())
            os.replace(candidate, path)
        finally:
            candidate.unlink(missing_ok=True)


def unit_state(runner, unit):
    return dict(line.split("=", 1) for line in runner(
        "systemctl", "show", "--all", "--property=FragmentPath,DropInPaths,ActiveState,UnitFileState", unit,
    ).splitlines() if "=" in line)


def migrate(unit_dir, sender_path, apply=False, runner=run, checker_path=Path(CHECKER)):
    for unit in (NEW_SERVICE, NEW_TIMER):
        candidate = unit_dir / unit
        if candidate.exists() or candidate.is_symlink():
            raise ValueError("Canonical health unit already exists")
    old_service = unit_state(runner, OLD_SERVICE)
    old_timer = unit_state(runner, OLD_TIMER)
    for unit, state in ((OLD_SERVICE, old_service), (OLD_TIMER, old_timer)):
        if state.get("FragmentPath") != str(unit_dir / unit):
            raise ValueError("An incumbent unit has a different fragment")
    if (old_timer.get("ActiveState"), old_timer.get("UnitFileState")) != ("active", "enabled"):
        raise ValueError("The incumbent health timer is not enabled and active")
    old_service_text, service_mode = read_owned(unit_dir / OLD_SERVICE)
    old_timer_text, timer_mode = read_owned(unit_dir / OLD_TIMER)
    old_sender, sender_mode = read_owned(sender_path)
    read_owned(checker_path)
    service_description = read_label_override(unit_dir, OLD_SERVICE, old_service.get("DropInPaths"))
    timer_description = read_label_override(unit_dir, OLD_TIMER, old_timer.get("DropInPaths"))
    units, sender = render(old_service_text, old_timer_text, old_sender, service_description, timer_description)

    with tempfile.TemporaryDirectory(prefix="pasofi-health-unit-") as temp:
        scratch = Path(temp)
        for unit, text in units.items():
            (scratch / unit).write_text(text)
        staged_sender = scratch / "alert-sender"
        staged_sender.write_text(sender)
        runner("bash", "-n", str(staged_sender))
        runner("systemd-analyze", "verify", str(scratch / NEW_SERVICE), str(scratch / NEW_TIMER))
    if not apply:
        return "PasoFi health rename preflight passed. The installed scheduler is unchanged."

    runner(str(checker_path))
    installed = []
    activation_attempted = False
    sender_changed = False
    try:
        runner("systemctl", "disable", "--now", OLD_TIMER)
        stopped = unit_state(runner, OLD_TIMER)
        if (stopped.get("ActiveState"), stopped.get("UnitFileState")) != ("inactive", "disabled"):
            raise RuntimeError("The incumbent health timer did not deactivate")
        if unit_state(runner, OLD_SERVICE).get("ActiveState") not in {"inactive", "failed"}:
            raise RuntimeError("Wait for the incumbent health service to finish")
        for unit, mode in ((NEW_SERVICE, service_mode), (NEW_TIMER, timer_mode)):
            path = unit_dir / unit
            write_atomic(path, units[unit], mode)
            installed.append(path)
        if sender != old_sender:
            write_atomic(sender_path, sender, sender_mode)
            sender_changed = True
        runner("systemctl", "daemon-reload")
        activation_attempted = True
        runner("systemctl", "enable", "--now", NEW_TIMER)
        active = unit_state(runner, NEW_TIMER)
        if (active.get("ActiveState"), active.get("UnitFileState")) != ("active", "enabled"):
            raise RuntimeError("The canonical timer did not activate")
    except Exception:
        if activation_attempted:
            runner("systemctl", "disable", "--now", NEW_TIMER)
            inactive = unit_state(runner, NEW_TIMER)
            if inactive.get("ActiveState") not in {"inactive", "failed"} or inactive.get("UnitFileState") != "disabled":
                raise RuntimeError("Canonical timer may still be active. Inspect it before restoring the old timer.")
            if unit_state(runner, NEW_SERVICE).get("ActiveState") not in {"inactive", "failed"}:
                raise RuntimeError("Wait for the canonical health service to finish before restoring the old timer.")
        if sender_changed:
            write_atomic(sender_path, old_sender, sender_mode)
        for path in installed:
            path.unlink()
        if installed:
            runner("systemctl", "daemon-reload")
        runner("systemctl", "enable", "--now", OLD_TIMER)
        raise
    return "PasoFi health timer is active under pasofi-health.timer."


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Switch the verified installed timer")
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.exit(1, "This procedure requires the authorized root operator.\n")
    unit_dir = Path("/etc/systemd/system")
    if not args.apply:
        print(migrate(unit_dir, Path(SENDER)))
        return
    fd = os.open("/run/lock/pasofi-health-rename.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print(migrate(unit_dir, Path(SENDER), apply=True))


if __name__ == "__main__":
    main()
