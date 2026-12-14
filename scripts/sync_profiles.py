#!/usr/bin/env python3
"""Copy this plugin into named Hermes profiles and enable it in each.

    python3 scripts/sync_profiles.py              # every live profile
    python3 scripts/sync_profiles.py research ops # only these

Real files, never symlinks: Hermes serves a plugin only from inside its profile's own
``plugins`` folder, judged on resolved paths.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Callable

PLUGIN_ID = "gemini-live-inline"
SOURCE = Path(__file__).resolve().parent.parent

_SKIP_FILES = shutil.ignore_patterns("__pycache__", ".pytest_cache", "tests", "*.pyc", ".DS_Store", ".git", ".env")
_UNLISTED_PREFIXES = ("qa-", "zz-")
_IDENTITY_MARKERS = ("config.yaml", ".env", "SOUL.md", "profile.yaml", "auth.json", "state.db")


def discover(root: Path, *, include_test: bool = False) -> list[str]:
    """Live profile names: a real profile folder, not deleted, not QA or scratch."""
    profiles = root / "profiles"
    if profiles.is_symlink() or not profiles.is_dir():
        return []
    return [home.name for home in sorted(profiles.iterdir())
            if home.is_dir() and not home.is_symlink() and home.name != "default"
            and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", home.name)
            and (include_test or not home.name.startswith(_UNLISTED_PREFIXES))
            and not (profiles / ".deleted" / home.name).exists()
            and any((home / marker).is_file() for marker in _IDENTITY_MARKERS)]


def copy_plugin(source: Path, profile_home: Path) -> Path:
    """Replace the profile's copy with a fresh one of ``source``; returns where it is."""
    plugins = profile_home / "plugins"
    if plugins.is_symlink() or profile_home.is_symlink() or profile_home.parent.is_symlink():
        raise ValueError("Profile and plugins directories must be real directories.")
    plugins.mkdir(exist_ok=True)
    target = plugins / PLUGIN_ID
    # Staged outside ``plugins`` so Hermes never discovers a half-copied plugin.
    with tempfile.TemporaryDirectory(prefix=f".{PLUGIN_ID}-", dir=profile_home) as staging:
        fresh = Path(staging) / "new"
        def ignore(directory: str, names: list[str]) -> set[str]:
            skipped = _SKIP_FILES(directory, names)
            for name in set(names) - skipped:
                if (Path(directory) / name).is_symlink():
                    raise ValueError(f"Unexpected link in plugin source: {name}")
            return skipped

        shutil.copytree(source, fresh, ignore=ignore)
        old = Path(staging) / "old"
        had_target = target.exists() or target.is_symlink()
        if had_target:
            target.rename(old)
        try:
            fresh.rename(target)
        except OSError:
            if had_target:
                old.rename(target)
            raise
    return target


def enable_plugin(name: str, root: Path) -> None:
    hermes = shutil.which("hermes")
    if not hermes:
        raise RuntimeError("the hermes command is not on PATH")
    subprocess.run([hermes, "-p", name, "plugins", "enable", PLUGIN_ID],
                   check=True, stdin=subprocess.DEVNULL, timeout=120, env={**os.environ, "HERMES_HOME": str(root)})


def sync(names: list[str], source: Path = SOURCE,
         enable: Callable[[str], None] | None = None) -> dict[str, str]:
    """``{profile: error}`` for the ones that failed; ``source`` is ``<root>/plugins/<id>``."""
    root = source.parent.parent
    if source.parent.name != "plugins" or root.parent.name == "profiles":
        raise SystemExit(f"Run this from the main install's plugin folder, not {source}.")
    known = discover(root, include_test=bool(names))
    failed: dict[str, str] = {}
    for name in names or known:
        if name not in known:
            failed[name] = "no such profile"
            continue
        try:
            copy_plugin(source, root / "profiles" / name)
            if enable is None:
                enable_plugin(name, root)
            else:
                enable(name)
        except Exception as exc:
            failed[name] = f"{type(exc).__name__}: {exc}"
        else:
            print(f"{name}: synced and enabled")
    return failed


def main(argv: list[str]) -> int:
    failed = sync(argv)
    for name, error in failed.items():
        print(f"{name}: FAILED, {error}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
