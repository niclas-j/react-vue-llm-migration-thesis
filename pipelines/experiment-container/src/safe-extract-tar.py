#!/usr/bin/env python3
"""Extrahiert einen gzip-komprimierten Tar-Snapshot ohne Pfad- oder Link-Escapes."""

from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile


def safe_member_path(root: Path, name: str) -> Path:
    portable = PurePosixPath(name)
    if portable.is_absolute() or not portable.parts or any(part in ("", ".", "..") for part in portable.parts):
        raise ValueError(f"Unsicherer Archivpfad: {name!r}")
    return root.joinpath(*portable.parts)


def safe_link_target(root: Path, member: tarfile.TarInfo) -> Path:
    link = PurePosixPath(member.linkname)
    if link.is_absolute():
        raise ValueError(f"Absolutes Linkziel im Archiv: {member.name!r} -> {member.linkname!r}")
    base = PurePosixPath(member.name).parent if member.issym() else PurePosixPath()
    parts: list[str] = []
    for part in (base / link).parts:
        if part in ("", "."):
            continue
        if part == "..":
            if not parts:
                raise ValueError(f"Link verlässt Snapshot: {member.name!r} -> {member.linkname!r}")
            parts.pop()
        else:
            parts.append(part)
    if not parts:
        raise ValueError(f"Leeres Linkziel im Archiv: {member.name!r}")
    return root.joinpath(*parts)


def extract(archive: Path, root: Path, validate_only: bool = False) -> None:
    with tarfile.open(archive, mode="r:gz") as source:
        members = source.getmembers()
        names: set[str] = set()
        for member in members:
            safe_member_path(root, member.name)
            if member.name in names:
                raise ValueError(f"Doppelter Archivpfad: {member.name!r}")
            names.add(member.name)
            if not (member.isdir() or member.isreg() or member.issym() or member.islnk()):
                raise ValueError(f"Unzulässiger Archivtyp: {member.name!r}")
            if member.issym() or member.islnk():
                safe_link_target(root, member)

        if validate_only:
            return

        root.mkdir(parents=True, exist_ok=False)

        for member in members:
            target = safe_member_path(root, member.name)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)

        for member in members:
            if not member.isreg():
                continue
            target = safe_member_path(root, member.name)
            target.parent.mkdir(parents=True, exist_ok=True)
            payload = source.extractfile(member)
            if payload is None:
                raise ValueError(f"Dateiinhalt fehlt: {member.name!r}")
            with payload, target.open("xb") as output:
                shutil.copyfileobj(payload, output)
            os.chmod(target, member.mode & 0o777)

        for member in members:
            if not member.islnk():
                continue
            target = safe_member_path(root, member.name)
            linked = safe_link_target(root, member)
            if not linked.is_file():
                raise ValueError(f"Hardlinkziel fehlt oder ist keine Datei: {member.name!r}")
            target.parent.mkdir(parents=True, exist_ok=True)
            os.link(linked, target)

        for member in members:
            if not member.issym():
                continue
            target = safe_member_path(root, member.name)
            safe_link_target(root, member)
            target.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(member.linkname, target)

        for member in reversed(members):
            if member.isdir():
                os.chmod(safe_member_path(root, member.name), member.mode & 0o777)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--validate-only":
        extract(Path(sys.argv[2]), Path("/snapshot"), validate_only=True)
    elif len(sys.argv) == 3:
        extract(Path(sys.argv[1]), Path(sys.argv[2]))
    else:
        raise SystemExit("Aufruf: safe-extract-tar.py <archive.tar.gz> <ziel> | --validate-only <archive.tar.gz>")
