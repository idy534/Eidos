from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from eidos_runtime.application.agent_catalog import AgentCatalog

import base64
import hashlib
import io
import errno
import json
import logging
import math
import os
from pathlib import Path
import re
import stat
import warnings
from collections.abc import Callable

from PIL import Image
from charset_normalizer import from_bytes

from eidos_runtime.application.errors import ApplicationError
from eidos_runtime.application.extensions import ExtensionApplication
from eidos_runtime.db.storage import SessionStore
from eidos_runtime.domain.input_reference import (
    MAX_PASTED_TEXT_BYTES, MAX_REFERENCE_TEXT_CHARS, PASTED_TEXT_SOURCE, InputReference, InputSnapshot,
)
from eidos_runtime.persistence.input_context import InputContextRepository
from eidos_runtime.protocol.input_context import (
    DraftReadRequest, DraftWriteRequest, DraftResponse, InputPrepareRequest,
    InputReadRequest, InputReferenceResponse, InputPreviewResponse,
    InputReadAssetRequest, InputReadAssetResponse,
)
from eidos_runtime.tools.view_image import (
    MAX_VIEW_IMAGE_PIXELS, ViewImageError, ViewImageRootAuthority, detect_image_mime, read_authorized_image,
)
from eidos_runtime.i18n import msg, t

MAX_FILE_BYTES = 10 * 1024 * 1024
# Previews cross the bounded JSON-RPC channel; the stored pasted text stays whole.
PREVIEW_TRUNCATED_MARKER = msg('\n[预览已截断，完整内容已保存]')
# Formats Pillow decodes without extra dependencies. Only clipboard pastes are
# re-encoded; a selected file keeps its original bytes and hash.
CLIPBOARD_CONVERTIBLE_FORMATS = frozenset({'WEBP', 'GIF', 'TIFF', 'BMP'})
_REASON = re.compile(r'[a-z_]{1,64}')
_LOGGER = logging.getLogger('eidos.input')




class InputContextApplication:
    def __init__(self, store: SessionStore, extensions: ExtensionApplication, scan_text: Callable[[str], str], agents: AgentCatalog | None = None,
                 skill_workspace: Callable[[str | None, str | None], Path | None] = lambda _session, _project: None):
        self.store = store
        self.repository = InputContextRepository(store.database)
        self.extensions = extensions
        self.scan_text = scan_text
        self.agents = agents or AgentCatalog(store.database.data_directory)
        self.skill_workspace = skill_workspace

    def prepare(self, request: InputPrepareRequest) -> InputReferenceResponse:
        try:
            snapshot = self._prepare(request)
            self.repository.save(snapshot)
            return InputReferenceResponse(reference=snapshot.reference)
        except ApplicationError:
            raise
        except (OSError, ValueError, UnicodeError) as error:
            _LOGGER.warning(
                'input reference rejected kind=%s origin=%s reason=%s',
                request.kind, request.origin, _rejection_reason(error),
            )
            raise ApplicationError('INVALID_PARAMS', '引用不可用，请检查路径、格式或大小。') from error

    def _prepare(self, request: InputPrepareRequest) -> InputSnapshot:
        kind, source = request.kind, request.source
        label = request.label or source
        text, comment, image, mime, selection_id, plugin_id = '', None, None, None, None, request.plugin_id
        image_tokens = 0
        status = 'content'
        raw = b''
        agent_definition = None
        if kind in {'file', 'directory', 'image'}:
            path = Path(source).expanduser().resolve(strict=True)
            data = self.store.database.data_directory
            if data is not None and path.is_relative_to(data.resolve()):
                if request.session_id is None:
                    raise ApplicationError('WORKSPACE_SENSITIVE_PATH')
                workspace = self.store.workspace_for_session(request.session_id).path.resolve()
                if workspace == data.resolve() or not path.is_relative_to(workspace):
                    raise ApplicationError('WORKSPACE_SENSITIVE_PATH')
            source, label = str(path), path.name or str(path)
            descriptor = _open_path(path)
            try:
                before = os.fstat(descriptor)
                if stat.S_ISDIR(before.st_mode):
                    kind, status = 'directory', 'location'
                    names = []
                    with local_files.scan_directory(descriptor) as entries:
                        for entry in entries:
                            if len(names) >= 200:
                                names.append(t('…目录摘要仅包含前 200 项'))
                                break
                            names.append(entry.name + ('/' if entry.is_dir(follow_symlinks=False) else ''))
                    text = t('目录位置；未读取子文件内容，也未授予写权限。\n') + '\n'.join(sorted(names))
                    raw = text.encode()
                else:
                    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > MAX_FILE_BYTES:
                        raise ValueError('unsafe_or_large_file')
                    with os.fdopen(os.dup(descriptor), 'rb') as stream:
                        raw = stream.read(MAX_FILE_BYTES + 1)
                    after = os.fstat(descriptor)
                    if len(raw) > MAX_FILE_BYTES or _identity(before) != _identity(after):
                        raise ValueError('file_changed')
                    if path.suffix.lower() in {'.png', '.jpg', '.jpeg'} or kind == 'image':
                        try:
                            if local_files.WINDOWS:
                                # The selected file was read through a pinned Windows handle above.
                                mime = detect_image_mime(raw)
                            else:
                                picture = read_authorized_image(source, ViewImageRootAuthority(path.parent))
                                if hashlib.sha256(raw).hexdigest() != picture.sha256:
                                    raise ValueError('file_changed')
                                mime = picture.mime
                        except ViewImageError as error:
                            if error.code != 'invalid_image' or request.origin != 'clipboard':
                                raise
                            raw = _clipboard_png(raw)
                            mime = detect_image_mime(raw)
                        kind = 'image'
                        image = base64.b64encode(raw).decode('ascii')
                        with Image.open(io.BytesIO(raw)) as picture:
                            image_tokens = 1024 + math.ceil(picture.width / 512) * math.ceil(picture.height / 512) * 256
                        text = t('图片内容已固定。')
                    elif path.suffix.lower() not in {'.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.zip', '.gz', '.tar', '.7z'} and b'\0' not in raw and len(raw) <= 256 * 1024:
                        decoded = from_bytes(raw).best()
                        if decoded is not None:
                            lines = str(decoded).splitlines(keepends=True)
                            if request.start_line is not None:
                                if request.end_line > len(lines):
                                    raise ValueError('line_range_outside_file')
                                lines = lines[request.start_line - 1:request.end_line]
                                label += f':{request.start_line}-{request.end_line}'
                            full_text = ''.join(lines)
                            text = full_text[:MAX_REFERENCE_TEXT_CHARS - 40]
                            if len(full_text) > len(text):
                                text += t('\n[引用内容已截断]')
                        else:
                            status = 'location'
                    else:
                        status = 'location'
                    if status == 'location':
                        text = t('仅提供文件位置和版本；文件未被解析。后续读取仍遵循当前 Run 权限。')
            finally:
                os.close(descriptor)
            if request.origin == 'clipboard':
                if kind != 'image':
                    raise ValueError('clipboard_requires_image')
                source, label = 'clipboard:image', t('粘贴的图片')
        elif kind == 'history':
            try:
                if request.item_ids:
                    title, text = self.repository.history_excerpt(source, request.item_ids)
                else:
                    # A whole Session is a pointer the model reads on demand.
                    title, text = self.repository.history_pointer(source)
                    status = 'location'
            except ValueError as error:
                if str(error) == 'history_empty':
                    raise ApplicationError('INVALID_PARAMS', '该会话暂无可引用的对话内容。') from error
                if str(error) == 'session_not_found':
                    raise ApplicationError('INVALID_PARAMS', '会话不存在或已被删除。') from error
                raise
            label = request.label or title
            raw = text.encode()
        elif kind == 'excerpt':
            text = request.text or ''
            if not text.strip():
                raise ValueError('empty_excerpt')
            if request.comment is not None:
                trimmed_comment = request.comment.strip()
                comment = trimmed_comment or None
            raw = text.encode() if comment is None else json.dumps([text, comment], ensure_ascii=False).encode()
        elif kind == 'text':
            text = request.text or ''
            if not text.strip():
                raise ValueError('empty_text')
            if len(text.encode('utf-8')) > MAX_PASTED_TEXT_BYTES:
                raise ValueError('text_too_large')
            source = PASTED_TEXT_SOURCE
            label = request.label or t('粘贴文本.txt')
            raw = text.encode()
        else:
            status, selection_id = 'selection', source
            if kind == 'agent':
                catalog, diagnostics = self.agents.scan()
                agent_definition = next((value for value in catalog.definitions if value.name == source), None)
                if agent_definition is None:
                    reason = next((value.reason for value in diagnostics.agents if value.name == source), None)
                    raise ApplicationError('INVALID_PARAMS', reason or diagnostics.error or 'Agent 不存在或不可用。')
                label = agent_definition.name
                model = agent_definition.model.model_dump_json(by_alias=False) if agent_definition.model else t('继承父 Run')
                text = (t('名称：{name}\n说明：{description}\n基础职责：{role}\n模型设置：{model}\n\n', name=agent_definition.name,
                          description=agent_definition.description, role=agent_definition.base_role, model=model)
                        + agent_definition.instructions)
                raw = agent_definition.model_dump_json().encode()
            elif kind == 'skill':
                workspace = self.skill_workspace(request.session_id, request.project_id)
                selected = next((item for item in self.extensions.list_skills(workspace).skills if item.qualified_id == source and item.available and item.enabled), None)
                if selected is None:
                    raise ValueError('skill_unavailable')
                label, text = selected.name, selected.description
                raw = selected.content_hash.encode()
            elif kind == 'plugin':
                selected = next((item for item in self.extensions.list_plugins().plugins if item.id == source and item.enabled and item.status == 'installed'), None)
                if selected is None:
                    raise ValueError('plugin_unavailable')
                label, text = selected.name, selected.description
                raw = selected.content_hash.encode()
            elif kind == 'mcp':
                selected = next((item for item in self.extensions.list_mcp_servers().servers if item.server_id == source and item.plugin_id == plugin_id and item.available and item.consented), None)
                if selected is None:
                    raise ValueError('mcp_unavailable')
                label = source
                text = t('用户选择此 MCP；工具调用仍需遵循当前权限与审批。')
                raw = selected.model_dump_json().encode()
        text = self.scan_text(text)
        if comment is not None:
            comment = self.scan_text(comment).strip() or None
        source = self.scan_text(source)
        label = self.scan_text(label)[:512]
        digest = hashlib.sha256(raw).hexdigest()
        id_parts: list[object] = [kind, source, label, text, digest, plugin_id]
        if comment is not None:
            id_parts.append(comment)
        identifier = hashlib.sha256(json.dumps(id_parts, ensure_ascii=False).encode()).hexdigest()
        reference = InputReference(id=identifier, kind=kind, label=label, source=source, sha256=digest, status=status, size=len(raw))
        return InputSnapshot(reference=reference, text=text, comment=comment, image=image, mime=mime, image_token_estimate=image_tokens, selection_id=selection_id, plugin_id=plugin_id, agent_definition=agent_definition)

    def read(self, request: InputReadRequest) -> InputPreviewResponse:
        try:
            snapshot = self.repository.read(request.id)
        except ValueError as error:
            raise ApplicationError('RESOURCE_NOT_FOUND') from error
        thumbnail = None
        if snapshot.image:
            with Image.open(io.BytesIO(base64.b64decode(snapshot.image))) as picture:
                picture.thumbnail((480, 480))
                buffer = io.BytesIO()
                picture.convert('RGB').save(buffer, format='JPEG', quality=75)
                thumbnail = 'data:image/jpeg;base64,' + base64.b64encode(buffer.getvalue()).decode()
        text = snapshot.text
        if len(text) > MAX_REFERENCE_TEXT_CHARS:
            marker = t(PREVIEW_TRUNCATED_MARKER)
            text = text[:MAX_REFERENCE_TEXT_CHARS - len(marker)] + marker
        return InputPreviewResponse(reference=snapshot.reference, text=text, comment=snapshot.comment, thumbnail=thumbnail)

    def read_asset(self, request: InputReadAssetRequest) -> InputReadAssetResponse:
        try:
            snapshot = self.repository.read(request.id)
        except ValueError as error:
            raise ApplicationError('RESOURCE_NOT_FOUND') from error
        if not snapshot.image:
            raise ApplicationError('INVALID_PARAMS', '引用不包含图片内容。')
        raw = base64.b64decode(snapshot.image)
        chunk = raw[request.offset : request.offset + 192 * 1024]
        complete = request.offset + len(chunk) >= len(raw)
        return InputReadAssetResponse(
            id=request.id,
            data=base64.b64encode(chunk).decode('ascii'),
            mime_type=snapshot.mime or 'image/png',
            size_bytes=len(raw),
            next_offset=request.offset + len(chunk),
            complete=complete,
        )

    def read_draft(self, request: DraftReadRequest) -> DraftResponse:
        self._validate_draft_key(request.key)
        draft = self.repository.read_draft(request.key)
        return DraftResponse(text=draft.text, references=list(draft.references))

    def write_draft(self, request: DraftWriteRequest) -> DraftResponse:
        self._validate_draft_key(request.key)
        draft = self.repository.write_draft(request.key, self.scan_text(request.text), request.references)
        return DraftResponse(text=draft.text, references=list(draft.references))

    def _validate_draft_key(self, key: str) -> None:
        if key not in {'personal', 'new-conversation'} and self.store.read_session(key) is None:
            raise ApplicationError('RESOURCE_NOT_FOUND')

    def validate_selections(self, snapshots: list[InputSnapshot], session_id: str | None = None) -> None:
        """Recheck selected extensions; ``session_id`` locates project Skills."""
        for snapshot in snapshots:
            if snapshot.reference.status != 'selection':
                continue
            current = self._prepare(InputPrepareRequest(
                kind=snapshot.reference.kind, source=snapshot.selection_id or snapshot.reference.source,
                pluginId=snapshot.plugin_id, sessionId=session_id,
            ))
            if current.reference.sha256 != snapshot.reference.sha256:
                raise ApplicationError('INVALID_STATE', '扩展已经变化，请移除引用后重新选择。')


def _clipboard_png(raw: bytes) -> bytes:
    """Re-encode a pasted WebP, GIF, TIFF or BMP image as PNG."""
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as picture:
                if picture.format not in CLIPBOARD_CONVERTIBLE_FORMATS:
                    raise ValueError('unsupported_image_format')
                if picture.width < 1 or picture.height < 1 or picture.width * picture.height > MAX_VIEW_IMAGE_PIXELS:
                    raise ValueError('image_too_large')
                has_alpha = picture.mode in {'RGBA', 'LA', 'PA'} or 'transparency' in picture.info
                converted = picture.convert('RGBA' if has_alpha else 'RGB')
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as error:
        raise ValueError('image_too_large') from error
    buffer = io.BytesIO()
    converted.save(buffer, format='PNG')
    data = buffer.getvalue()
    if len(data) > MAX_FILE_BYTES:
        raise ValueError('image_too_large')
    return data


def _rejection_reason(error: BaseException) -> str:
    """Return a log-safe reason code; never the path or file content."""
    if isinstance(error, ViewImageError):
        return error.code
    if isinstance(error, OSError):
        return errno.errorcode.get(error.errno or 0, type(error).__name__)
    message = str(error)
    return message if _REASON.fullmatch(message) else type(error).__name__


def _open_path(path: Path) -> int:
    if local_files.WINDOWS:
        return local_files.open_directory(path) if path.is_dir() else local_files.open_file(path)
    descriptor = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for index, part in enumerate(path.parts[1:]):
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            if index < len(path.parts) - 2:
                flags |= os.O_DIRECTORY
            child = os.open(part, flags, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _identity(value: os.stat_result) -> tuple[int, ...]:
    return (value.st_dev, value.st_ino, value.st_uid, value.st_size, value.st_mtime_ns, value.st_ctime_ns)
