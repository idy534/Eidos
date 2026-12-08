"""NTFS handles for the Runtime's local filesystem operations."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager
import ctypes
from ctypes import wintypes
from functools import lru_cache
import msvcrt
import os
from pathlib import Path, PureWindowsPath
import re
import stat
import threading
import time
from typing import TypeVar


_kernel = ctypes.WinDLL("kernel32", use_last_error=True)
_security = ctypes.WinDLL("advapi32", use_last_error=True)
_ntdll = ctypes.WinDLL("ntdll")


def _api(library: ctypes.WinDLL, name: str, result: object, *arguments: object):
    function = getattr(library, name)
    function.restype = result
    function.argtypes = arguments
    return function


_DWORD = wintypes.DWORD
_HANDLE = wintypes.HANDLE
_PTR = ctypes.c_void_p
_DWORD_PTR = ctypes.POINTER(_DWORD)
_PTR_PTR = ctypes.POINTER(_PTR)
_create_file = _api(
    _kernel, "CreateFileW", _HANDLE, wintypes.LPCWSTR, _DWORD, _DWORD, _PTR,
    _DWORD, _DWORD, _HANDLE,
)
_close = _api(_kernel, "CloseHandle", wintypes.BOOL, _HANDLE)
_final_path = _api(_kernel, "GetFinalPathNameByHandleW", _DWORD, _HANDLE, wintypes.LPWSTR, _DWORD, _DWORD)
_logical_drives = _api(_kernel, "GetLogicalDrives", _DWORD)
_drive_type = _api(_kernel, "GetDriveTypeW", wintypes.UINT, wintypes.LPCWSTR)
_volume = _api(
    _kernel, "GetVolumeInformationW", wintypes.BOOL, wintypes.LPCWSTR, wintypes.LPWSTR,
    _DWORD, _DWORD_PTR, _DWORD_PTR, _DWORD_PTR, wintypes.LPWSTR, _DWORD,
)
_get_process = _api(_kernel, "GetCurrentProcess", _HANDLE)
_open_token = _api(_security, "OpenProcessToken", wintypes.BOOL, _HANDLE, _DWORD, ctypes.POINTER(_HANDLE))
_token_info = _api(_security, "GetTokenInformation", wintypes.BOOL, _HANDLE, wintypes.INT, _PTR, _DWORD, _DWORD_PTR)
_set_token_info = _api(_security, "SetTokenInformation", wintypes.BOOL, _HANDLE, wintypes.INT, _PTR, _DWORD)
_local_free = _api(_kernel, "LocalFree", _PTR, _PTR)
_sid_string = _api(_security, "ConvertSidToStringSidW", wintypes.BOOL, _PTR, _PTR_PTR)
_security_info = _api(
    _security, "GetSecurityInfo", _DWORD, _HANDLE, wintypes.INT, _DWORD,
    _PTR_PTR, _PTR_PTR, _PTR_PTR, _PTR_PTR, _PTR_PTR,
)
_get_ace = _api(_security, "GetAce", wintypes.BOOL, _PTR, _DWORD, _PTR_PTR)
_set_file_info = _api(
    _kernel, "SetFileInformationByHandle", wintypes.BOOL, _HANDLE, wintypes.INT, _PTR, _DWORD,
)
_move = _api(_kernel, "MoveFileExW", wintypes.BOOL, wintypes.LPCWSTR, wintypes.LPCWSTR, _DWORD)
_open_relative_file = _api(
    _ntdll, "NtOpenFile", ctypes.c_long, ctypes.POINTER(_HANDLE), _DWORD, _PTR, _PTR,
    _DWORD, _DWORD,
)
_status_to_error = _api(_ntdll, "RtlNtStatusToDosError", _DWORD, ctypes.c_long)

_INVALID_HANDLE = ctypes.c_void_p(-1).value
_READ_ATTRIBUTES = 0x80
_LIST_DIRECTORY = 1
_READ_CONTROL = 0x20000
_DELETE = 0x10000
_GENERIC_READ = 0x80000000
_GENERIC_WRITE = 0x40000000
_SHARE_READ_WRITE = 0x3
_SHARE_DELETE = 0x4
_OBJ_CASE_INSENSITIVE = 0x40
_OBJ_DONT_REPARSE = 0x1000
_FILE_OPEN_REPARSE_POINT = 0x00200000
_FILE_DIRECTORY = 0x10
_FILE_REPARSE = 0x400
_OPEN_EXISTING = 3
_OPEN_ALWAYS = 4
_CREATE_NEW = 1
_TOKEN_QUERY = 0x0008
_TOKEN_ADJUST_DEFAULT = 0x0080
_TOKEN_USER = 1
_TOKEN_GROUPS = 2
_TOKEN_OWNER = 4
_ADMIN_SID = "S-1-5-32-544"
_SYSTEM_SID = "S-1-5-18"
_TRANSIENT_SHARE_ERRORS = frozenset({32, 33})  # ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
_SHARE_RETRY_DELAYS = (0.02, 0.05, 0.1, 0.2)
_DIRECTORY_AND_REPARSE_FLAGS = 0x02200000
_EXTENDED_PREFIX = "\\\\?\\"
_T = TypeVar("_T")


class _SidAndAttributes(ctypes.Structure):
    _fields_ = [("sid", _PTR), ("attributes", _DWORD)]


class _FileAttributes(ctypes.Structure):
    _fields_ = [("attributes", _DWORD), ("tag", _DWORD)]


class _RenameInfo(ctypes.Structure):
    _fields_ = [
        ("replace", _DWORD), ("root", _HANDLE), ("length", _DWORD), ("name", wintypes.WCHAR * 1),
    ]


class _UnicodeString(ctypes.Structure):
    _fields_ = [("length", wintypes.USHORT), ("maximum_length", wintypes.USHORT), ("buffer", _PTR)]


class _ObjectAttributes(ctypes.Structure):
    _fields_ = [
        ("length", _DWORD), ("root_directory", _HANDLE),
        ("object_name", ctypes.POINTER(_UnicodeString)), ("attributes", _DWORD),
        ("security_descriptor", _PTR), ("security_quality_of_service", _PTR),
    ]


class _IoStatusBlock(ctypes.Structure):
    _fields_ = [("status_or_pointer", _PTR), ("information", ctypes.c_size_t)]


_get_file_info = _api(
    _kernel, "GetFileInformationByHandleEx", wintypes.BOOL, _HANDLE, wintypes.INT, _PTR, _DWORD,
)


def _error(code: int | None = None) -> OSError:
    return ctypes.WinError(ctypes.get_last_error() if code is None else code)


def _extended(path: Path) -> str:
    return _EXTENDED_PREFIX + str(path)


def logical_drive_roots() -> tuple[str, ...]:
    drives = _logical_drives()
    if not drives:
        raise _error()
    return tuple(f"{letter}:\\" for index, letter in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ") if drives & (1 << index))


def _check_local_path(path: Path) -> None:
    if (
        not path.is_absolute()
        or len(path.drive) != 2
        or path.drive[1] != ":"
        or any(not valid_name(part) for part in path.parts[1:])
        or _drive_type(path.anchor) != 3  # DRIVE_FIXED
    ):
        raise PermissionError("Windows paths must be on a local drive")
    filesystem = ctypes.create_unicode_buffer(32)
    if not _volume(path.anchor, None, 0, None, None, None, filesystem, len(filesystem)):
        raise _error()
    if filesystem.value != "NTFS":
        raise PermissionError("Windows paths must be on NTFS")


_WINDOWS_UNSAFE_NAME_CHARS = re.compile(r'[\x00-\x1f<>:"/\\|?*]')
_WINDOWS_RESERVED_PREFIXES = frozenset({"CON", "PRN", "AUX", "NUL", "COM", "LPT"})
_PINNED_DIRECTORIES = threading.local()


def valid_name(name: str) -> bool:
    if not name or name[-1] in ". " or _WINDOWS_UNSAFE_NAME_CHARS.search(name) is not None:
        return False
    if len(name) >= 3 and name[:3].upper() in _WINDOWS_RESERVED_PREFIXES:
        return not PureWindowsPath(name).is_reserved()
    return True


def _path_for_handle(handle: int) -> Path:
    buffer = ctypes.create_unicode_buffer(512)
    result = _final_path(handle, buffer, len(buffer), 0)
    if result == 0 or result > 32768:
        raise _error()
    if result >= len(buffer):
        buffer = ctypes.create_unicode_buffer(result)
        result = _final_path(handle, buffer, len(buffer), 0)
        if not 0 < result < len(buffer):
            raise _error()
    if not buffer.value.startswith(_EXTENDED_PREFIX):
        raise PermissionError("Windows file has no local DOS path")
    return Path(buffer.value[len(_EXTENDED_PREFIX):])


def _require_kind(handle: int, *, directory: bool) -> None:
    information = _FileAttributes()
    if not _get_file_info(handle, 9, ctypes.byref(information), ctypes.sizeof(information)):
        raise _error()
    if information.attributes & _FILE_REPARSE:
        raise PermissionError("Windows reparse points are outside the local file scope")
    if bool(information.attributes & _FILE_DIRECTORY) != directory:
        raise PermissionError("Windows file type does not match the requested operation")
    if directory:
        flags = _DWORD()
        if not _get_file_info(handle, 23, ctypes.byref(flags), ctypes.sizeof(flags)):
            raise _error()  # FileCaseSensitiveInfo
        if flags.value & 1:
            raise PermissionError("case-sensitive Windows directories are outside the local file scope")


def _open_handle(
    path: Path, access: int, *, directory: bool, share: int = _SHARE_READ_WRITE,
    disposition: int = _OPEN_EXISTING,
) -> int:
    handle = _create_file(_extended(path), access, share, None, disposition, _DIRECTORY_AND_REPARSE_FLAGS, None)
    if handle == _INVALID_HANDLE:
        raise _error()
    try:
        _require_kind(handle, directory=directory)
        # Refuse alternate names for protected paths, including 8.3 aliases.
        if _path_for_handle(handle) != path:
            raise PermissionError("Windows file name does not match its canonical path")
        return handle
    except BaseException:
        _close(handle)
        raise


def _open_stat_child(parent: int, name: str, *, directory: bool) -> int:
    encoded = name.encode("utf-16-le", errors="surrogatepass")
    if len(encoded) > 0xFFFC:
        raise PermissionError("Windows file name is too long")
    buffer = ctypes.create_string_buffer(encoded + b"\0\0")
    relative = _UnicodeString(len(encoded), len(encoded) + 2, ctypes.addressof(buffer))
    attributes = _ObjectAttributes(
        ctypes.sizeof(_ObjectAttributes), parent, ctypes.pointer(relative),
        _OBJ_CASE_INSENSITIVE | _OBJ_DONT_REPARSE,
    )
    handle = _HANDLE()
    status = _open_relative_file(
        ctypes.byref(handle),
        _LIST_DIRECTORY | _READ_ATTRIBUTES if directory else _READ_ATTRIBUTES,
        ctypes.byref(attributes), ctypes.byref(_IoStatusBlock()),
        _SHARE_READ_WRITE if directory else _SHARE_READ_WRITE | _SHARE_DELETE,
        _FILE_OPEN_REPARSE_POINT,
    )
    if status < 0:
        raise _error(_status_to_error(status))
    return handle.value


def _active_pinned_directories() -> list[tuple[Path, int]]:
    stack = getattr(_PINNED_DIRECTORIES, "stack", None)
    if stack is None:
        stack = []
        _PINNED_DIRECTORIES.stack = stack
    return stack


def _find_pinned_ancestor(path: Path) -> tuple[Path, int] | None:
    best: tuple[Path, int] | None = None
    best_depth = -1
    path_parts = path.parts
    for pinned_path, pinned_handle in _active_pinned_directories():
        pinned_parts = pinned_path.parts
        depth = len(pinned_parts)
        if depth > best_depth and path_parts[:depth] == pinned_parts:
            best = (pinned_path, pinned_handle)
            best_depth = depth
    return best


@contextmanager
def pinned_directory(path: Path) -> Iterator[int]:
    """Pin ``path`` and all its ancestors on the current thread for batched reads."""
    with _pinned_directory(path) as handle:
        stack = _active_pinned_directories()
        entry = (path, handle)
        stack.append(entry)
        try:
            yield handle
        finally:
            stack.pop()


@contextmanager
def _pinned_directory(path: Path, *, rename_target: Path | None = None) -> Iterator[int]:
    if rename_target is None:
        ancestor = _find_pinned_ancestor(path)
        if ancestor is not None:
            base_path, base_handle = ancestor
            if path == base_path:
                yield base_handle
                return
            relative_parts = path.parts[len(base_path.parts):]
            if any(not valid_name(part) for part in relative_parts):
                raise PermissionError("Windows paths must be on a local drive")
            with ExitStack() as stack:
                current = base_path
                handle = base_handle
                for part in relative_parts:
                    current = current / part
                    handle = _open_handle(current, _LIST_DIRECTORY | _READ_ATTRIBUTES, directory=True, share=1)
                    stack.callback(_close, handle)
                yield handle
            return
    _check_local_path(path)
    with ExitStack() as stack:
        anchor = Path(path.anchor)
        for depth in range(1, len(path.parts) + 1):
            current = anchor.joinpath(*path.parts[1:depth])
            # MoveFileExW needs write sharing on the destination parent. Keep
            # every pinned directory protected against deletion or replacement.
            share = _SHARE_READ_WRITE if current == rename_target else 1
            handle = _open_handle(current, _LIST_DIRECTORY | _READ_ATTRIBUTES, directory=True, share=share)
            stack.callback(_close, handle)
        yield handle


@contextmanager
def _pinned_parent(path: Path | str, dir_fd: int | None) -> Iterator[Path]:
    name = Path(path)
    if dir_fd is None:
        if _find_pinned_ancestor(name.parent) is not None:
            if not valid_name(name.name):
                raise PermissionError("Windows paths must be on a local drive")
        else:
            _check_local_path(name)
        with _pinned_directory(name.parent):
            yield name
        return
    if name.anchor or not name.parts or any(not valid_name(part) for part in name.parts):
        raise PermissionError("invalid Windows relative path")
    root = _path_for_handle(msvcrt.get_osfhandle(dir_fd))
    original = os.fstat(dir_fd)
    with _pinned_directory(root):
        named = root.stat()
        if (named.st_dev, named.st_ino) != (original.st_dev, original.st_ino):
            raise PermissionError("Windows directory identity changed")
        if name.parent == Path("."):
            yield root / name
        else:
            with _pinned_directory(root / name.parent):
                yield root / name


def _require_named_directory(root: Path, descriptor: int) -> None:
    named, opened = root.stat(), os.fstat(descriptor)
    if (named.st_dev, named.st_ino) != (opened.st_dev, opened.st_ino):
        raise PermissionError("Windows directory identity changed")


@contextmanager
def named_directory(descriptor: int, *, rename_target: Path | None = None) -> Iterator[Path]:
    root = _path_for_handle(msvcrt.get_osfhandle(descriptor))
    with _pinned_directory(root, rename_target=rename_target):
        _require_named_directory(root, descriptor)
        yield root


def _retry_sharing_violation(
    operation: Callable[[], _T], *, cancel: threading.Event | None = None,
) -> _T:
    for delay in _SHARE_RETRY_DELAYS:
        try:
            return operation()
        except OSError as error:
            if getattr(error, "winerror", None) not in _TRANSIENT_SHARE_ERRORS:
                raise
            if cancel is not None and cancel.is_set():
                raise
            if cancel is not None:
                if cancel.wait(delay):
                    raise
            else:
                time.sleep(delay)
    return operation()


def replace_in(descriptor: int, source: str, target: str) -> None:
    """Rename one entry of an open directory, sharing writes only on that directory."""
    if not valid_name(source) or not valid_name(target):
        raise PermissionError("invalid Windows file name")
    root = _path_for_handle(msvcrt.get_osfhandle(descriptor))
    # As in replace(), MoveFileExW opens this parent for writing.
    def _attempt() -> None:
        with _pinned_directory(root, rename_target=root):
            _require_named_directory(root, descriptor)
            if not _move(_extended(root / source), _extended(root / target), 0x9):  # REPLACE_EXISTING | WRITE_THROUGH
                raise _error()

    _retry_sharing_violation(_attempt)


def remove_tree_in(descriptor: int, name: str) -> None:
    """Remove one local directory tree of an open directory without following reparse points."""
    if not valid_name(name):
        raise PermissionError("invalid Windows file name")
    with named_directory(descriptor) as root:
        target = root / name
        metadata = target.lstat()
        if (
            stat.S_ISLNK(metadata.st_mode)
            or metadata.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not stat.S_ISDIR(metadata.st_mode)
        ):
            raise PermissionError("Windows tree root must be a local directory")
        _remove_local_tree(target)


def _remove_local_tree(path: Path) -> None:
    # Junctions and symbolic links inside the tree are removed, never traversed.
    with os.scandir(path) as entries:
        children = [Path(entry.path) for entry in entries]
    for child in children:
        metadata = child.lstat()
        if metadata.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            if metadata.st_file_attributes & stat.FILE_ATTRIBUTE_DIRECTORY:
                os.rmdir(child)
            else:
                os.unlink(child)
        elif stat.S_ISDIR(metadata.st_mode):
            _remove_local_tree(child)
        else:
            os.unlink(child)
    os.rmdir(path)


def descriptor_path(descriptor: int) -> Path:
    return _path_for_handle(msvcrt.get_osfhandle(descriptor))


def open_directory(path: Path | str, *, dir_fd: int | None = None) -> int:
    with _pinned_parent(path, dir_fd) as target:
        handle = _open_handle(target, _LIST_DIRECTORY | _READ_ATTRIBUTES | _READ_CONTROL, directory=True)
    return _as_fd(handle, os.O_RDONLY)


def open_file(
    path: Path | str, flags: int, *, dir_fd: int | None = None,
) -> int:
    access_mode = flags & (os.O_WRONLY | os.O_RDWR)
    access = _READ_CONTROL | _READ_ATTRIBUTES
    if access_mode != os.O_WRONLY:
        access |= _GENERIC_READ
    if access_mode:
        access |= _GENERIC_WRITE
    disposition = _OPEN_EXISTING
    if flags & os.O_CREAT:
        disposition = _CREATE_NEW if flags & os.O_EXCL else _OPEN_ALWAYS
    with _pinned_parent(path, dir_fd) as target:
        handle = _open_handle(target, access, directory=False, disposition=disposition)
    fd = _as_fd(handle, access_mode | (flags & os.O_APPEND))
    if flags & os.O_TRUNC:
        try:
            os.ftruncate(fd, 0)
        except BaseException:
            os.close(fd)
            raise
    return fd


def _as_fd(handle: int, flags: int) -> int:
    try:
        return msvcrt.open_osfhandle(handle, flags | os.O_BINARY | os.O_NOINHERIT)
    except BaseException:
        _close(handle)
        raise


def lstat_at(path: Path | str, descriptor: int) -> os.stat_result:
    with _pinned_parent(path, descriptor) as target:
        return target.lstat()


class DirectoryStatWalker:
    """Stat sorted names relative to cached NTFS directory handles."""

    def __init__(self, root_fd: int) -> None:
        self._root_fd = root_fd
        self._root_path: Path | None = None
        self._root_descriptor: int | None = None
        self._parts: list[str] = []
        self._handles: list[int] = []
        self._rejected_dirs: set[tuple[str, ...]] = set()

    def __enter__(self) -> DirectoryStatWalker:
        descriptor = os.dup(self._root_fd)
        try:
            root = _path_for_handle(msvcrt.get_osfhandle(descriptor))
            with _pinned_directory(root):
                _require_named_directory(root, descriptor)
        except BaseException:
            os.close(descriptor)
            raise
        self._root_descriptor = descriptor
        self._root_path = root
        return self

    def __exit__(self, *_args: object) -> None:
        self.close()

    def close(self) -> None:
        while self._handles:
            _close(self._handles.pop())
        self._parts.clear()
        self._rejected_dirs.clear()
        if self._root_descriptor is not None:
            os.close(self._root_descriptor)
            self._root_descriptor = None
        self._root_path = None

    def lstat(self, parts: tuple[str, ...]) -> os.stat_result:
        if self._root_path is None or self._root_descriptor is None:
            raise OSError("directory stat walker is not open")
        if not parts or any(part in {"", ".", ".."} or not valid_name(part) for part in parts):
            raise OSError("invalid Windows relative path")
        parent_parts = parts[:-1]
        if self._rejected_dirs:
            for depth in range(1, len(parent_parts) + 1):
                if parent_parts[:depth] in self._rejected_dirs:
                    raise PermissionError("Windows directory is outside the local file scope")
        common = 0
        while (
            common < len(self._parts)
            and common < len(parent_parts)
            and self._parts[common] == parent_parts[common]
        ):
            common += 1
        while len(self._parts) > common:
            self._parts.pop()
            _close(self._handles.pop())
        current = self._root_path.joinpath(*self._parts)
        parent = self._handles[-1] if self._handles else msvcrt.get_osfhandle(self._root_descriptor)
        # Handle-relative opens avoid resolving the cached ancestors by name.
        # The directory handles can share writes and still prevent replacement.
        for index, part in enumerate(parent_parts[common:], start=common + 1):
            current = current / part
            try:
                handle = _open_stat_child(parent, part, directory=True)
                try:
                    _require_kind(handle, directory=True)
                    if _path_for_handle(handle) != current:
                        raise PermissionError("Windows file name does not match its canonical path")
                except BaseException:
                    _close(handle)
                    raise
            except OSError:
                self._rejected_dirs.add(parent_parts[:index])
                raise
            self._parts.append(part)
            self._handles.append(handle)
            parent = handle
        descriptor = _as_fd(_open_stat_child(parent, parts[-1], directory=False), os.O_RDONLY)
        try:
            return os.fstat(descriptor)
        finally:
            os.close(descriptor)


def mkdir_at(path: str, descriptor: int, mode: int) -> None:
    with _pinned_parent(path, descriptor) as target:
        target.mkdir(mode=mode)


def rmdir_at(path: str, descriptor: int) -> None:
    with _pinned_parent(path, descriptor) as target:
        _remove(target, directory=True)


def unlink_at(path: str, descriptor: int) -> None:
    with _pinned_parent(path, descriptor) as target:
        _remove(target, directory=False)


def _remove(path: Path, *, directory: bool) -> None:
    handle = _open_handle(path, _DELETE, directory=directory, share=1)
    try:
        mark_for_deletion(handle)
    finally:
        _close(handle)


def mark_for_deletion(handle: int) -> None:
    disposition = ctypes.c_ubyte(1)
    if not _set_file_info(handle, 4, ctypes.byref(disposition), ctypes.sizeof(disposition)):
        raise _error()


@contextmanager
def commit_handle(
    path: Path, *, write: bool = False, delete_access: bool = False,
    rename_target: Path | None = None, cancel: threading.Event | None = None,
) -> Iterator[int]:
    """Hold an existing regular file against rename, deletion and other writers.

    ``rename_target`` names the directory a later ``publish_open_file`` renames
    into; its pin shares writes so the rename can open it.
    """
    access = _GENERIC_READ | _READ_CONTROL
    flags = os.O_RDONLY
    if write:
        access |= _GENERIC_WRITE
        flags = os.O_RDWR
    if delete_access:
        access |= _DELETE
    _check_local_path(path)
    with _pinned_directory(path.parent, rename_target=rename_target):
        handle = _retry_sharing_violation(
            lambda: _open_handle(path, access, directory=False, share=1),
            cancel=cancel,
        )
        descriptor = _as_fd(handle, flags)
        try:
            yield descriptor
        finally:
            os.close(descriptor)


def delete_open_file(descriptor: int) -> None:
    mark_for_deletion(msvcrt.get_osfhandle(descriptor))


def publish_open_file(
    descriptor: int, target: Path, *, cancel: threading.Event | None = None,
) -> None:
    # The source is the validated open handle. FileRenameInfo with Replace
    # false provides an exclusive, same-volume name publication. As with
    # MoveFileExW in replace(), the rename opens the destination directory for
    # writing, so every pin the caller holds on it must share writes.
    _check_local_path(target)
    name = _extended(target).encode("utf-16-le")
    size = _RenameInfo.name.offset + len(name) + 2
    buffer = ctypes.create_string_buffer(max(size, ctypes.sizeof(_RenameInfo)))
    info = _RenameInfo.from_buffer(buffer)
    info.length = len(name)
    ctypes.memmove(ctypes.addressof(buffer) + _RenameInfo.name.offset, name, len(name))
    handle = msvcrt.get_osfhandle(descriptor)

    def _attempt() -> None:
        with _pinned_directory(target.parent, rename_target=target.parent):
            if not _set_file_info(handle, 3, buffer, size):
                raise _error()

    _retry_sharing_violation(_attempt, cancel=cancel)


def replace(source: Path, target: Path, *, cancel: threading.Event | None = None) -> None:
    _check_local_path(source)
    _check_local_path(target)

    def _attempt() -> None:
        with (
            _pinned_directory(source.parent, rename_target=target.parent),
            _pinned_directory(target.parent, rename_target=target.parent),
        ):
            if not _move(_extended(source), _extended(target), 0x9):  # REPLACE_EXISTING | WRITE_THROUGH
                raise _error()

    _retry_sharing_violation(_attempt, cancel=cancel)


def _sid_text(sid: int) -> str:
    result = _PTR()
    if not _sid_string(sid, ctypes.byref(result)):
        raise _error()
    try:
        return ctypes.wstring_at(result)
    finally:
        _local_free(result)


def _token_sid_info(token: _HANDLE, information_class: int) -> ctypes.Array:
    size = _DWORD()
    _token_info(token, information_class, None, 0, ctypes.byref(size))
    if not 0 < size.value <= 65536:
        raise _error()
    buffer = ctypes.create_string_buffer(size.value)
    if not _token_info(token, information_class, buffer, size, ctypes.byref(size)):
        raise _error()
    return buffer


@lru_cache(maxsize=1)
def _current_sid() -> str:
    token = _HANDLE()
    if not _open_token(_get_process(), _TOKEN_QUERY, ctypes.byref(token)):
        raise _error()
    try:
        buffer = _token_sid_info(token, _TOKEN_USER)
        return _sid_text(ctypes.cast(buffer, _PTR_PTR).contents.value)
    finally:
        _close(token)


def _token_has_group_sid(token: _HANDLE, expected_sid: str) -> bool:
    try:
        buffer = _token_sid_info(token, _TOKEN_GROUPS)
    except OSError:
        return False
    count = ctypes.c_uint32.from_buffer(buffer, 0).value
    # TOKEN_GROUPS starts with DWORD GroupCount followed by a pointer-aligned
    # SID_AND_ATTRIBUTES array.
    offset = ctypes.alignment(_SidAndAttributes)
    entry_size = ctypes.sizeof(_SidAndAttributes)
    for index in range(count):
        position = offset + index * entry_size
        if position + entry_size > len(buffer):
            break
        entry = _SidAndAttributes.from_buffer(buffer, position)
        if entry.sid and _sid_text(entry.sid) == expected_sid:
            return True
    return False


@lru_cache(maxsize=1)
def _current_owner_sids() -> frozenset[str]:
    """Return NTFS owner SIDs allowed for a controlled workspace write.

    Windows assigns BUILTIN\\Administrators (S-1-5-32-544) as the default NTFS
    owner for files created by elevated shells, IDEs, or git clones run under
    an administrator account. Accept S-1-5-32-544 only when the current account
    actually belongs to BUILTIN\\Administrators (including UAC split tokens),
    while continuing to reject SYSTEM, TrustedInstaller, and other user SIDs.
    """
    owners = {_current_sid()}
    token = _HANDLE()
    if _open_token(_get_process(), _TOKEN_QUERY, ctypes.byref(token)):
        try:
            owner_buffer = _token_sid_info(token, _TOKEN_OWNER)
            default_owner = _sid_text(ctypes.cast(owner_buffer, _PTR_PTR).contents.value)
            if default_owner == _ADMIN_SID or _token_has_group_sid(token, _ADMIN_SID):
                owners.add(_ADMIN_SID)
        except OSError:
            pass
        finally:
            _close(token)
    return frozenset(owners)


def configure_process_file_owner() -> None:
    """Use the current user as the default owner, including in elevated Runtime processes."""
    token = _HANDLE()
    if not _open_token(_get_process(), _TOKEN_QUERY | _TOKEN_ADJUST_DEFAULT, ctypes.byref(token)):
        raise _error()
    try:
        user = _token_sid_info(token, _TOKEN_USER)
        owner = _token_sid_info(token, _TOKEN_OWNER)
        user_sid = ctypes.cast(user, _PTR_PTR).contents
        if _sid_text(user_sid.value) != _sid_text(ctypes.cast(owner, _PTR_PTR).contents.value):
            if not _set_token_info(token, _TOKEN_OWNER, ctypes.byref(user_sid), ctypes.sizeof(user_sid)):
                raise _error()
    finally:
        _close(token)


def _check_security(
    handle: int, *, private: bool, asset: bool, allow_administrators: bool = False,
) -> bool:
    owner, dacl, descriptor = _PTR(), _PTR(), _PTR()
    status = _security_info(
        handle, 1, 0x5 if private or asset else 0x1, ctypes.byref(owner), None,
        ctypes.byref(dacl) if private or asset else None, None, ctypes.byref(descriptor),
    )
    if status:
        raise _error(status)
    try:
        sid = _current_sid()
        allowed = {sid, _SYSTEM_SID, _ADMIN_SID}  # SYSTEM, Administrators
        permitted_owners = {sid}
        if asset:
            permitted_owners = allowed
        elif allow_administrators and not private:
            permitted_owners = _current_owner_sids()
        if not owner or _sid_text(owner.value) not in permitted_owners:
            return False
        if not (private or asset):
            return True
        if not dacl:
            return False
        # ACL header: revision, reserved, byte size, entry count, reserved.
        count = ctypes.c_ushort.from_address(dacl.value + 4).value
        allowed.add("S-1-3-4")  # OWNER RIGHTS, used by CPython's private mkdir
        for index in range(count):
            ace = _PTR()
            if not _get_ace(dacl, index, ctypes.byref(ace)):
                raise _error()
            kind = ctypes.c_ubyte.from_address(ace.value).value
            if kind == 1:  # ACCESS_DENIED_ACE_TYPE
                continue
            if kind != 0:
                return False
            if _sid_text(ace.value + 8) not in allowed:
                mask = ctypes.c_uint32.from_address(ace.value + 4).value
                write_rights = 0x500D0116  # generic write/all, write/append/attributes, delete, change ACL/owner
                if not asset or mask & write_rights:
                    return False
        return True
    finally:
        _local_free(descriptor)


def owner_matches(
    path: Path | int, *, private: bool = False, asset: bool = False,
    allow_administrators: bool = False,
) -> bool:
    """Check NTFS ownership. Only controlled workspace writes may opt in to group ownership."""
    try:
        if isinstance(path, int):
            return _check_security(
                msvcrt.get_osfhandle(path), private=private, asset=asset,
                allow_administrators=allow_administrators,
            )
        with _pinned_parent(path, None) as target:
            metadata = target.lstat()
            handle = _open_handle(target, _READ_CONTROL | _READ_ATTRIBUTES, directory=stat.S_ISDIR(metadata.st_mode))
            try:
                return _check_security(
                    handle, private=private, asset=asset, allow_administrators=allow_administrators,
                )
            finally:
                _close(handle)
    except OSError:
        return False


def read_verified_file(
    path: Path, *, max_bytes: int, private: bool = False, owned: bool = False,
) -> bytes:
    """Open one regular file, verify owner/ACL on the open handle, and read its bytes."""
    access = _GENERIC_READ | _READ_ATTRIBUTES
    if private or owned:
        access |= _READ_CONTROL
    with _pinned_parent(path, None) as target:
        handle = _open_handle(target, access, directory=False)
        try:
            if (private or owned) and not _check_security(handle, private=private, asset=False):
                raise PermissionError("Windows file ownership or ACL check failed")
            descriptor = _as_fd(handle, os.O_RDONLY)
        except BaseException:
            _close(handle)
            raise
    with os.fdopen(descriptor, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > max_bytes:
            raise PermissionError("Windows file is invalid or exceeds size limit")
        data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise PermissionError("Windows file exceeds size limit")
    return data


def executable_version(path: Path) -> str:
    version = ctypes.WinDLL("version", use_last_error=True)
    version.GetFileVersionInfoSizeW.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p]
    version.GetFileVersionInfoSizeW.restype = wintypes.DWORD
    version.GetFileVersionInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p]
    version.VerQueryValueW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, ctypes.POINTER(_PTR), _DWORD_PTR]
    size = version.GetFileVersionInfoSizeW(str(path), None)
    if not 0 < size <= 1024 * 1024:
        return "unknown"
    data = ctypes.create_string_buffer(size)
    info, length = _PTR(), _DWORD()
    if not version.GetFileVersionInfoW(str(path), 0, size, data) or not version.VerQueryValueW(
        data, "\\", ctypes.byref(info), ctypes.byref(length),
    ):
        return "unknown"
    if not info or length.value < 16:
        return "unknown"
    words = ctypes.cast(info, _DWORD_PTR)
    if words[0] != 0xFEEF04BD:  # VS_FIXEDFILEINFO signature
        return "unknown"
    ms, ls = words[2], words[3]
    return f"{ms >> 16}.{ms & 0xFFFF}.{ls >> 16}.{ls & 0xFFFF}"
