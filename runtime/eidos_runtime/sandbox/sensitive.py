from __future__ import annotations

from eidos_runtime.infrastructure import local_files

from functools import lru_cache
from hashlib import sha256
import os
from pathlib import Path
import re
import stat
import time
from typing import Callable, Literal

from pydantic import Field

from eidos_runtime.domain.capacity import CapacityExceeded

from eidos_runtime.protocol.schemas import ClosedModel


MAX_SCAN_BYTES = 512 * 1024
SCAN_TIMEOUT_SECONDS = 1.0
# SHA-256 of the built-in resource with LF line endings. Update with the rules.
_BUILTIN_RULES_SHA256 = "20b9eb6a33a39abb28520fbe0e223290d3b221ea75af425064111ee847e5ef70"
_MAX_BUILTIN_RULES_BYTES = 64 * 1024
_INCOMPLETE_SECRET_ASSIGNMENT = re.compile(
    r"(?is)\b(?:password|passwd|token|secret)\s*[:=]\s*$"
)
_PRESENTATION_BEARER_TOKEN = re.compile(
    r"(?i:\bBearer)[ \t]+[A-Za-z0-9._~+/-]{16,}=*"
)
_PRESENTATION_AWS_ACCESS_KEY_ID = re.compile(r"\bAKIA[0-9A-Z]{16}\b")


# The private_key pattern matches only a PEM header, not the key body after it, so
# replacing the match would leave the key behind: such a value is withheld whole.
WITHHELD_RULE_IDS = frozenset({"private_key"})


class SensitiveScanError(RuntimeError):
    pass


class SensitiveScanCapacityError(SensitiveScanError, CapacityExceeded):
    pass


class SensitiveContentDenied(SensitiveScanError):
    def __init__(self, rule_id: str) -> None:
        super().__init__("sensitive content denied")
        self.rule_id = rule_id


class SensitiveRule(ClosedModel):
    id: str
    version: int
    priority: int
    action: Literal["deny", "redact", "allow_with_audit"]
    pattern: str


class SensitiveRuleSet(ClosedModel):
    version: Literal[1]
    rules: list[SensitiveRule]


class ScanResult(ClosedModel):
    text: str
    audited_rule_ids: list[str] = Field(default_factory=list, alias="auditedRuleIds")


class SensitiveScanner:
    def __init__(self, rules_path: Path | None = None) -> None:
        path = rules_path if rules_path is not None else Path(__file__).with_name("sensitive_rules.json")
        try:
            metadata = path.lstat()
            if local_files.is_link(metadata) or not stat.S_ISREG(metadata.st_mode):
                raise ValueError("rules resource is not a regular file")
            if local_files.WINDOWS and rules_path is None:
                # A checkout or bundle can inherit shared NTFS write permissions.
                # Verify the exact bytes passed to the parser against the built-in digest.
                with os.fdopen(local_files.open_file(path), "rb") as resource:
                    raw = resource.read(_MAX_BUILTIN_RULES_BYTES + 1)
                normalized = raw.replace(b"\r\n", b"\n")
                if (
                    len(raw) > _MAX_BUILTIN_RULES_BYTES
                    or sha256(normalized).hexdigest() != _BUILTIN_RULES_SHA256
                ):
                    raise ValueError("built-in rules resource failed integrity verification")
                contents = normalized.decode("utf-8")
            else:
                if not local_files.trusted_asset(path, metadata):
                    raise ValueError("rules resource has an untrusted owner or permissions")
                contents = path.read_text(encoding="utf-8")
            rules = SensitiveRuleSet.model_validate_json(contents)
            ordered = sorted(rules.rules, key=lambda rule: (rule.priority, rule.id))
            if (
                len({rule.id for rule in ordered}) != len(ordered)
                or any(rule.version < 1 or rule.priority < 0 for rule in ordered)
            ):
                raise ValueError("duplicate rule id")
            self.rules = tuple((rule, re.compile(rule.pattern)) for rule in ordered)
            self.version = rules.version
        except Exception as error:
            raise SensitiveScanError("sensitive rules are invalid") from error

    def scan_text(
        self,
        value: str,
        *,
        max_bytes: int = MAX_SCAN_BYTES,
        reject_denied: bool = True,
        always_reject: frozenset[str] = frozenset(),
    ) -> ScanResult:
        if not isinstance(value, str):
            raise SensitiveScanError("text is invalid")
        encoded = value.encode("utf-8", errors="strict")
        if len(encoded) > max_bytes:
            raise SensitiveScanCapacityError("sensitive_scan_capacity")
        deadline = time.monotonic() + SCAN_TIMEOUT_SECONDS * max(1, len(encoded) / MAX_SCAN_BYTES)
        safe = value
        audited: list[str] = []
        for rule, pattern in self.rules:
            if time.monotonic() > deadline:
                raise SensitiveScanError("sensitive scan timed out")
            match = pattern.search(safe)
            if match is None:
                continue
            if rule.action == "deny":
                if reject_denied or rule.id in always_reject:
                    raise SensitiveContentDenied(rule.id)
                safe = pattern.sub(f"[REDACTED:{rule.id}]", safe)
                continue
            if rule.action == "redact":
                safe = pattern.sub(f"[REDACTED:{rule.id}]", safe)
            else:
                audited.append(rule.id)
        return ScanResult(text=safe, auditedRuleIds=audited)

    def redact_for_presentation(
        self, value: str, *, max_bytes: int = MAX_SCAN_BYTES
    ) -> ScanResult:
        """Redact recognizable credentials without blocking the operation."""
        try:
            result = self.scan_text(value, max_bytes=max_bytes, reject_denied=False)
        except SensitiveScanError:
            return ScanResult(text="[REDACTED:sensitive_scan_failed]")
        text = _PRESENTATION_BEARER_TOKEN.sub(
            "Bearer [REDACTED:bearer_token]", result.text
        )
        text = _PRESENTATION_AWS_ACCESS_KEY_ID.sub(
            "[REDACTED:aws_access_key_id]", text
        )
        return result.model_copy(update={"text": text})

    def scan_json(self, value: object, *, max_bytes: int = MAX_SCAN_BYTES) -> object:
        return self._map_json(value, lambda text: self.scan_text(text, max_bytes=max_bytes).text)

    def redact_json(self, value: object, *, max_bytes: int = MAX_SCAN_BYTES) -> object:
        """Replace every match in place; only a rule in WITHHELD_RULE_IDS rejects the value."""
        return self._map_json(value, lambda text: self.scan_text(
            text, max_bytes=max_bytes, reject_denied=False, always_reject=WITHHELD_RULE_IDS,
        ).text)

    def _map_json(self, value: object, scan: Callable[[str], str]) -> object:
        if isinstance(value, str):
            return scan(value)
        if value is None or isinstance(value, (bool, int, float)):
            return value
        if isinstance(value, list):
            return [self._map_json(item, scan) for item in value]
        if isinstance(value, tuple):
            return tuple(self._map_json(item, scan) for item in value)
        if isinstance(value, dict) and all(isinstance(key, str) for key in value):
            return {key: self._map_json(item, scan) for key, item in value.items()}
        raise SensitiveScanError("JSON value is invalid")


class StreamingSensitiveScanner:
    def __init__(
        self,
        scanner: SensitiveScanner,
        on_safe_text: Callable[[str], None] | None = None,
        *, max_bytes: int = MAX_SCAN_BYTES, truncate: bool = False,
    ) -> None:
        self.scanner = scanner
        self.max_bytes = max_bytes
        self.truncate = truncate
        self.truncated = False
        self.on_safe_text = on_safe_text
        self.parts: list[str] = []
        self.safe_parts: list[str] = []
        self.audited_rule_ids: list[str] = []
        self.bytes = 0

    def feed(self, chunk: str) -> None:
        try:
            size = len(chunk.encode("utf-8", errors="strict"))
        except UnicodeError as error:
            raise SensitiveScanError("stream encoding is invalid") from error
        if self.bytes + size > self.max_bytes:
            if not self.truncate:
                raise SensitiveScanCapacityError("sensitive_scan_capacity")
            chunk = chunk.encode("utf-8")[:max(0, self.max_bytes - self.bytes)].decode("utf-8", errors="ignore")
            self.truncated = True
        self.bytes += len(chunk.encode("utf-8"))
        self.parts.append(chunk)
        if self.on_safe_text is not None and "\n" in chunk:
            self._release_complete_lines()

    def finish(self) -> ScanResult:
        result = self.scanner.scan_text("".join(self.parts), max_bytes=self.max_bytes)
        self.parts.clear()
        self._release(result)
        return ScanResult(
            text="".join(self.safe_parts),
            auditedRuleIds=self.audited_rule_ids,
        )

    def _release_complete_lines(self) -> None:
        pending = "".join(self.parts)
        boundary = pending.rfind("\n") + 1
        if boundary == 0:
            return
        # ponytail: stream complete lines; require a streaming-safe rule dialect
        # before releasing token-sized fragments.
        incomplete = _INCOMPLETE_SECRET_ASSIGNMENT.search(pending[:boundary])
        if incomplete is not None:
            boundary = incomplete.start()
        if boundary == 0:
            return
        result = self.scanner.scan_text(pending[:boundary], max_bytes=self.max_bytes)
        self.parts[:] = [pending[boundary:]]
        self._release(result)

    def _release(self, result: ScanResult) -> None:
        self.safe_parts.append(result.text)
        for rule_id in result.audited_rule_ids:
            if rule_id not in self.audited_rule_ids:
                self.audited_rule_ids.append(rule_id)
        if self.on_safe_text is not None and result.text:
            self.on_safe_text(result.text)


@lru_cache(maxsize=1)
def default_scanner() -> SensitiveScanner:
    return SensitiveScanner()
