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

OLD_STAMP = '''stamp="$state/$(printf '%s' "$unit" | sha256sum | cut -d' ' -f1)"'''
HEALTH_STAMP = '''alert_key="$unit"
[[ "$unit" != pasofi-health.service ]] || alert_key=pamofi-health.service
stamp="$state/$(printf '%s' "$alert_key" | sha256sum | cut -d' ' -f1)"'''


def replaced_once(text, previous, current):
    if text.count(previous) != 1:
        raise ValueError("An installed alert definition differs from the reviewed form")
    return text.replace(previous, current, 1)


def render(service, timer, sender):
    for line in (f"ExecStart={CHECKER}", "OnFailure=pamofi-alert@%n.service"):
        if service.splitlines().count(line) != 1:
            raise ValueError("The installed health service changed")
    if [line for line in timer.splitlines() if line.startswith("Unit=")] != [f"Unit={OLD_SERVICE}"]:
        raise ValueError("The installed timer does not name the reviewed health service")
    new_units = {
        NEW_SERVICE: service.replace("Description=pasofi ", "Description=PasoFi ", 1),
        NEW_TIMER: timer.replace(f"Unit={OLD_SERVICE}", f"Unit={NEW_SERVICE}", 1)
        .replace("Description=pasofi ", "Description=PasoFi ", 1),
    }
    sender = replaced_once(sender, OLD_STAMP, HEALTH_STAMP)
    sender = replaced_once(sender, "--title 'pasofi operational alert'", "--title 'PasoFi operational alert'")
    sender = replaced_once(sender, '--body "pasofi service ', '--body "PasoFi service ')
    return new_units, sender


def run(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, text=True, timeout=160).stdout


def read_owned(path):
    meta = path.lstat()
    if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid() or meta.st_mode & 0o022:
        raise ValueError("Untrusted installed alert file")
    return path.read_text(), stat.S_IMODE(meta.st_mode)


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
    for unit in (OLD_SERVICE, OLD_TIMER):
        state = unit_state(runner, unit)
        if state.get("FragmentPath") != str(unit_dir / unit) or state.get("DropInPaths") != "":
            raise ValueError("An incumbent unit has a different fragment or active drop-ins")
    old_timer = unit_state(runner, OLD_TIMER)
    if (old_timer.get("ActiveState"), old_timer.get("UnitFileState")) != ("active", "enabled"):
        raise ValueError("The incumbent health timer is not enabled and active")
    old_service_text, service_mode = read_owned(unit_dir / OLD_SERVICE)
    old_timer_text, timer_mode = read_owned(unit_dir / OLD_TIMER)
    old_sender, sender_mode = read_owned(sender_path)
    read_owned(checker_path)
    units, sender = render(old_service_text, old_timer_text, old_sender)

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
