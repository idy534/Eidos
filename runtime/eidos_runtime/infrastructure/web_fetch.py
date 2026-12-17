from __future__ import annotations

import codecs
from contextlib import aclosing
from dataclasses import dataclass
from html.parser import HTMLParser
from ipaddress import IPv4Address, IPv6Address, ip_address, ip_network
import re
import socket
from typing import Callable, Protocol, cast
from urllib.parse import urlsplit
import zlib

import anyio
from charset_normalizer import from_bytes
import httpx2 as httpx


MAX_URL_CHARS = 2048
MAX_RESPONSE_BYTES = 2 * 1024 * 1024
MAX_TEXT_BYTES = 64 * 1024
MAX_TITLE_CHARS = 512
FETCH_TIMEOUT_SECONDS = 30
MAX_REDIRECTS = 5

_PORTS = {"http": 80, "https": 443}
_REDIRECT_STATUS = {301, 302, 303, 307, 308}
_HTML_TYPES = {"text/html", "application/xhtml+xml"}
_TEXT_APPLICATION_TYPES = {
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-ndjson",
}
_ACCEPT = (
    "text/html, application/xhtml+xml, text/plain, text/markdown, "
    "application/json, application/xml;q=0.9, text/*;q=0.8"
)
_DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_LOCAL_SUFFIXES = (".localhost", ".local", ".internal", ".home.arpa")
_IPV6_UNICAST = ip_network("2000::/3")
# Exclude transition addresses and special ranges whose classification differs across Python releases.
_SPECIAL_NETWORKS = (
    ip_network("192.0.0.0/24"),
    ip_network("2001::/23"),
    ip_network("2002::/16"),
    ip_network("3fff::/20"),
)
_META_CHARSET = re.compile(
    rb"""<meta[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9._:-]+)""", re.IGNORECASE
)
# WHATWG Encoding labels that Python decodes more narrowly than browsers do.
_BROWSER_CHARSETS = {
    "gb2312": "gb18030",
    "gbk": "gb18030",
    "x-gbk": "gb18030",
    "ascii": "cp1252",
    "us-ascii": "cp1252",
    "iso-8859-1": "cp1252",
    "latin1": "cp1252",
}
_SKIP_ELEMENTS = {"script", "style", "template", "noscript", "iframe", "object", "svg"}
_VOID_ELEMENTS = set(
    "area base br col embed hr img input link meta param source track wbr".split()
)
_HEAD_ELEMENTS = {"base", "link", "meta", "noscript", "script", "style", "template", "title"}
_BLOCK_ELEMENTS = set(
    "address article aside blockquote dd details dialog div dl dt fieldset figcaption figure "
    "footer form header hgroup hr main nav ol p section summary table ul".split()
)
_HEADINGS = {f"h{level}": level for level in range(1, 7)}
# Elements whose end tag HTML lets authors omit, and the start tags that close them.
_PARAGRAPH_CLOSERS = frozenset(_BLOCK_ELEMENTS | set(_HEADINGS) | {"menu", "pre", "search"})
_IMPLIED_END = {
    "p": _PARAGRAPH_CLOSERS,
    "li": frozenset({"li"}),
    "dt": frozenset({"dt", "dd"}),
    "dd": frozenset({"dt", "dd"}),
    "rt": frozenset({"rt", "rp"}),
    "rp": frozenset({"rt", "rp"}),
    "option": frozenset({"option", "optgroup", "hr"}),
    "optgroup": frozenset({"optgroup", "hr"}),
    "thead": frozenset({"tbody", "tfoot"}),
    "tbody": frozenset({"tbody", "tfoot"}),
    "tfoot": frozenset({"tbody"}),
    "tr": frozenset({"tr", "tbody", "thead", "tfoot"}),
    "td": frozenset({"td", "th", "tr", "tbody", "thead", "tfoot"}),
    "th": frozenset({"td", "th", "tr", "tbody", "thead", "tfoot"}),
}
# A sibling start tag cannot close an element across one of these containers.
_NESTING_BOUNDARIES = {
    "datalist", "dl", "iframe", "menu", "object", "ol", "select", "svg", "table", "template", "ul",
}
_WHITESPACE = re.compile(r"[ \t\n\r\f]+")
_CONTROLS = dict.fromkeys((set(range(32)) | set(range(127, 160))) - {9, 10, 13})


@dataclass(frozen=True)
class FetchedPage:
    url: str
    status_code: int
    content_type: str
    title: str
    text: str
    truncated: bool


class WebFetchFailure(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int | None = None,
        redirect_url: str | None = None,
        request_attempted: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.redirect_url = redirect_url
        self.request_attempted = request_attempted


class _ConnectionStream(Protocol):
    async def aclose(self) -> None: ...


async def _send(
    transport: httpx.AsyncBaseTransport, request: httpx.Request
) -> httpx.Response:
    opening_stream: _ConnectionStream | None = None

    async def trace(event: str, info: dict[str, object]) -> None:
        nonlocal opening_stream
        if event == "connection.connect_tcp.complete":
            opening_stream = cast(_ConnectionStream, info["return_value"])
        elif event == "connection.start_tls.complete":
            opening_stream = None

    if request.url.scheme == "https":
        request.extensions["trace"] = trace
    try:
        return await transport.handle_async_request(request)
    except anyio.get_cancelled_exc_class():
        # httpcore2's pool owns the stream after TLS, but cancellation may
        # interrupt the handshake before the stream is attached to the pool.
        if opening_stream is not None:
            with anyio.CancelScope(shield=True):
                await opening_stream.aclose()
        raise


def _check_url_text(value: str) -> None:
    if (
        not value
        or len(value) > MAX_URL_CHARS
        or "\\" in value
        or not value.isprintable()
        or any(character.isspace() for character in value)
    ):
        raise ValueError("invalid URL text")


def _check_address(address: IPv4Address | IPv6Address) -> None:
    if (
        not address.is_global
        or address.is_multicast
        or (
            isinstance(address, IPv6Address)
            and (address not in _IPV6_UNICAST or address.scope_id is not None)
        )
        or any(address in network for network in _SPECIAL_NETWORKS)
    ):
        raise WebFetchFailure(
            "web_fetch_blocked_target", "Web fetch only accesses public addresses."
        )


def public_page_url(value: str) -> httpx.URL:
    """Normalize the request before approval. Resolving the host is a separate network action."""
    try:
        _check_url_text(value)
        parts = urlsplit(value)
        if (
            parts.scheme not in _PORTS
            or not parts.hostname
            or "@" in parts.netloc
            or parts.port not in {None, _PORTS[parts.scheme]}
        ):
            raise ValueError("invalid URL origin")
        url = httpx.URL(value)
        host = url.raw_host.decode("ascii").removesuffix(".")
        try:
            address = ip_address(host)
        except ValueError:
            if len(host) > 253 or not all(
                _DNS_LABEL.fullmatch(label) for label in host.split(".")
            ):
                raise ValueError("invalid hostname") from None
            if "." not in host or host.endswith(_LOCAL_SUFFIXES):
                raise WebFetchFailure(
                    "web_fetch_blocked_target",
                    "Web fetch only accesses public addresses.",
                ) from None
        else:
            _check_address(address)
            host = address.compressed
        url = url.copy_with(host=host, fragment=None)
        if len(str(url)) > MAX_URL_CHARS:
            raise ValueError("normalized URL too long")
        return url
    except (ValueError, httpx.InvalidURL):
        raise WebFetchFailure(
            "web_fetch_invalid_url",
            "Use an absolute public HTTP or HTTPS URL with a default port and no credentials.",
        ) from None


async def _public_address(url: httpx.URL) -> IPv4Address | IPv6Address:
    host = url.raw_host.decode("ascii")
    try:
        address = ip_address(host)
    except ValueError:
        try:
            # A fully qualified name avoids system DNS search suffixes.
            records = await anyio.getaddrinfo(
                host + ".", _PORTS[url.scheme], type=socket.SOCK_STREAM
            )
        except OSError:
            raise WebFetchFailure(
                "web_fetch_dns_error", "The public hostname could not be resolved."
            ) from None
        addresses = [ip_address(record[4][0]) for record in records]
        if not addresses:
            raise WebFetchFailure(
                "web_fetch_dns_error", "The public hostname could not be resolved."
            )
        for candidate in addresses:
            _check_address(candidate)
        # Prefer IPv4 when a dual-stack host offers both. Connect to this numeric address only.
        return next(
            (candidate for candidate in addresses if candidate.version == 4),
            addresses[0],
        )
    _check_address(address)
    return address


def _https_upgrade(url: httpx.URL, target: httpx.URL) -> bool:
    """The same host moving from HTTP to HTTPS; both URLs already use default ports."""
    return url.scheme == "http" and target.scheme == "https" and target.raw_host == url.raw_host


def _redirect_target(url: httpx.URL, response: httpx.Response) -> httpx.URL:
    location = response.headers.get("location", "")
    try:
        _check_url_text(location)
        parts = urlsplit(location)
        if (
            (parts.scheme and not parts.netloc)
            or "@" in parts.netloc
            or location.startswith("///")
        ):
            raise ValueError("invalid redirect location")
        target = public_page_url(str(url.join(location)))
    except (ValueError, httpx.InvalidURL):
        raise WebFetchFailure(
            "web_fetch_invalid_redirect", "The server returned an invalid redirect URL."
        ) from None
    if target.origin != url.origin and not _https_upgrade(url, target):
        raise WebFetchFailure(
            "web_fetch_cross_origin_redirect",
            "The page redirects to a different origin. Fetch redirectUrl separately if authorized.",
            status_code=response.status_code,
            redirect_url=str(target),
        )
    return target


def _readable_type(content_type: str) -> bool:
    if content_type in _HTML_TYPES or content_type in _TEXT_APPLICATION_TYPES:
        return True
    if content_type.startswith("text/"):
        # An event stream never ends on its own.
        return content_type != "text/event-stream"
    return content_type.startswith("application/") and content_type.endswith(("+json", "+xml"))


class _BodyDecoder:
    """Undo a gzip or deflate content coding without inflating past the caller's limit."""

    def __init__(self, header: str, status: int) -> None:
        codings = [
            coding
            for value in header.split(",")
            if (coding := value.strip().lower()) and coding != "identity"
        ]
        self._inflater: zlib._Decompress | None = None
        if not codings:
            return
        if len(codings) == 1 and codings[0] in {"gzip", "x-gzip", "deflate"}:
            # Automatic header detection reads both gzip and zlib-wrapped deflate.
            self._inflater = zlib.decompressobj(zlib.MAX_WBITS | 32)
            return
        raise WebFetchFailure(
            "web_fetch_unsupported_encoding",
            "The server sent an unsupported content encoding.",
            status_code=status,
        )

    def decode(self, chunk: bytes, limit: int) -> bytes:
        if self._inflater is None:
            return chunk[:limit]
        return self._inflater.decompress(chunk, limit)

    def flush(self, limit: int) -> bytes:
        return b"" if self._inflater is None else self._inflater.flush()[:limit]


def _text_codec(label: str | None) -> str | None:
    if not label:
        return None
    name = label.strip().lower()
    try:
        info = codecs.lookup(_BROWSER_CHARSETS.get(name, name))
    except LookupError:
        return None
    # Labels such as "base64" name byte transforms, not text encodings.
    return info.name if getattr(info, "_is_text_encoding", True) else None


def _decode_text(raw: bytes, declared: str | None, *, html: bool, truncated: bool) -> str:
    # A byte order mark takes precedence over every declaration.
    for mark, codec in (
        (codecs.BOM_UTF8, "utf-8-sig"),
        (codecs.BOM_UTF16_LE, "utf-16"),
        (codecs.BOM_UTF16_BE, "utf-16"),
    ):
        if raw.startswith(mark):
            return raw.decode(codec, errors="replace")
    codec = _text_codec(declared)
    if codec is None and html and (match := _META_CHARSET.search(raw[:4096])):
        codec = _text_codec(match.group(1).decode("ascii"))
        # Bytes that parsed as ASCII markup cannot be UTF-16 without a byte order mark.
        if codec is not None and codec.startswith("utf-16"):
            codec = "utf-8"
    if codec is not None:
        return raw.decode(codec, errors="replace")
    try:
        # A download cut at its limit may end inside a UTF-8 sequence.
        return codecs.getincrementaldecoder("utf-8")().decode(raw, final=not truncated)
    except UnicodeDecodeError:
        pass
    guess = from_bytes(raw).best()
    return str(guess) if guess is not None else raw.decode("utf-8", errors="replace")


def _hidden(attrs: list[tuple[str, str | None]]) -> bool:
    for name, value in attrs:
        if name == "hidden":
            return True
        if name == "aria-hidden" and (value or "").strip().lower() == "true":
            return True
        if name == "style" and value and "display:none" in "".join(value.split()).lower():
            return True
    return False


class _HtmlText(HTMLParser):
    """Readable page text with Markdown links, headings, list items and code blocks."""

    def __init__(self, page: httpx.URL) -> None:
        super().__init__()
        self.title: list[str] = []
        self._page = page
        self._base = page
        self._base_set = False
        self._out: list[str] = []
        self._newlines = 2
        self._last = "\n"
        self._in_head = False
        self._in_title = False
        # Open elements of a hidden subtree; its first entry is the hidden element.
        self._skip: list[str] = []
        self._pre = 0
        self._pre_opened = False
        self._link: tuple[int, str | None] | None = None

    # -- tree events -------------------------------------------------------

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in _VOID_ELEMENTS:
            self.handle_endtag(tag)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self._skip:
            root = self._skip[0]
            closes_root = tag in _IMPLIED_END.get(root, ()) and not any(
                open_tag in _NESTING_BOUNDARIES for open_tag in self._skip[1:]
            )
            if not closes_root:
                if tag not in _VOID_ELEMENTS:
                    self._skip.append(tag)
                return
            # A sibling start tag implicitly ends the hidden element.
            self._skip.clear()
        if tag == "head":
            self._in_head = True
            return
        if tag == "body" or (self._in_head and tag not in _HEAD_ELEMENTS):
            self._in_head = False
            if tag == "body":
                return
        if tag == "title":
            self._in_title = True
            return
        if tag == "base":
            self._set_base(attrs)
            return
        if tag in _SKIP_ELEMENTS or _hidden(attrs):
            if tag not in _VOID_ELEMENTS:
                self._skip = [tag]
            return
        if self._in_head:
            return
        if tag == "a":
            self._open_link(attrs)
        elif tag == "br":
            self._line()
        elif tag == "pre":
            if self._pre == 0:
                self._block()
                self._emit("```\n")
                self._pre_opened = True
            self._pre += 1
        elif tag in _HEADINGS:
            self._block()
            self._emit("#" * _HEADINGS[tag] + " ")
        elif tag == "li":
            self._line()
            self._emit("- ")
        elif tag == "tr":
            self._line()
        elif tag in {"td", "th"}:
            if self._newlines == 0:
                self._emit(" | ")
        elif tag in _BLOCK_ELEMENTS:
            self._block()

    def handle_endtag(self, tag: str) -> None:
        if tag in _VOID_ELEMENTS:
            # Browsers read a stray </br> as a line break.
            if tag == "br" and not self._skip and not self._in_head:
                self._line()
            return
        if self._skip:
            if tag in self._skip:
                del self._skip[len(self._skip) - 1 - self._skip[::-1].index(tag):]
                return
            if self._skip[0] not in _IMPLIED_END:
                # A stray end tag inside a hidden subtree.
                return
            # An ancestor's end tag implicitly ends the hidden element.
            self._skip.clear()
        if tag == "head":
            self._in_head = False
            self._in_title = False
        elif tag == "title":
            self._in_title = False
        elif self._in_head:
            return
        elif tag == "a":
            self._close_link()
        elif tag == "pre":
            if self._pre:
                self._pre -= 1
                if self._pre == 0:
                    self._line()
                    self._emit("```")
                    self._block()
        elif tag in _HEADINGS or tag in _BLOCK_ELEMENTS:
            self._block()
        elif tag in {"li", "tr"}:
            self._line()

    def handle_data(self, data: str) -> None:
        if self._skip:
            return
        if self._in_title:
            self.title.append(data)
            return
        if self._in_head:
            return
        if self._pre:
            if self._pre_opened:
                # HTML ignores one newline right after <pre>.
                data = data.removeprefix("\r\n").removeprefix("\n")
                self._pre_opened = False
            self._emit(data)
            return
        text = _WHITESPACE.sub(" ", data)
        if self._last in {" ", "\n"}:
            text = text.lstrip(" ")
        self._emit(text)

    def text(self) -> str:
        self._close_link()
        if self._pre:
            self._line()
            self._emit("```")
        return "".join(self._out)

    # -- output ------------------------------------------------------------

    def _emit(self, text: str) -> None:
        if not text:
            return
        self._out.append(text)
        body = text.rstrip("\n")
        self._newlines = self._newlines + len(text) if not body else len(text) - len(body)
        self._last = text[-1]

    def _trim(self) -> None:
        if self._pre:
            return
        floor = self._link[0] if self._link is not None else 0
        while len(self._out) > floor:
            piece = self._out[-1].rstrip(" ")
            if piece:
                self._out[-1] = piece
                break
            self._out.pop()
        tail = self._out[-1] if self._out else "\n\n"
        self._newlines = len(tail) - len(tail.rstrip("\n"))
        self._last = tail[-1]

    def _line(self) -> None:
        if self._newlines == 0:
            self._trim()
            if self._newlines == 0:
                self._emit("\n")

    def _block(self) -> None:
        if self._newlines < 2:
            self._trim()
            self._emit("\n" * max(0, 2 - self._newlines))

    # -- links -------------------------------------------------------------

    def _set_base(self, attrs: list[tuple[str, str | None]]) -> None:
        href = next((value for name, value in attrs if name == "href" and value), None)
        if self._base_set or href is None:
            return
        self._base_set = True
        try:
            base = self._page.join(href.strip())
        except (httpx.InvalidURL, ValueError, UnicodeError):
            return
        if base.scheme in _PORTS:
            self._base = base

    def _link_target(self, href: str | None) -> str | None:
        if href is None or not (href := href.strip()) or href.startswith("#"):
            return None
        try:
            target = self._base.join(href).copy_with(fragment=None)
        except (httpx.InvalidURL, ValueError, UnicodeError):
            return None
        if target.scheme not in _PORTS or target == self._page:
            return None
        value = str(target)
        return value if len(value) <= MAX_URL_CHARS else None

    def _open_link(self, attrs: list[tuple[str, str | None]]) -> None:
        if self._pre:
            return
        # Anchors do not nest; a new one ends any anchor left open.
        self._close_link()
        href = next((value for name, value in attrs if name == "href" and value), None)
        self._link = (len(self._out), self._link_target(href))

    def _close_link(self) -> None:
        if self._link is None:
            return
        start, target = self._link
        self._link = None
        raw = "".join(self._out[start:])
        label = raw.strip()
        if target is None or not label or label == target:
            return
        if "\n" in label:
            # A block-level link such as a card keeps its text; its target follows on its own line.
            self._line()
            self._emit(f"<{target}>")
            return
        label = label.replace("[", "\\[").replace("]", "\\]")
        del self._out[start:]
        self._emit(
            (" " if raw[:1] == " " else "")
            + f"[{label}]({target})"
            + (" " if raw[-1:] == " " else "")
        )


async def _read_page(url: httpx.URL, response: httpx.Response) -> FetchedPage:
    status = response.status_code
    if not response.is_success or status == 206:
        raise WebFetchFailure(
            "web_fetch_http_error",
            f"The page returned HTTP {status}.",
            status_code=status,
        )
    content_type = (
        response.headers.get("content-type", "").partition(";")[0].strip().lower()
    )
    if not _readable_type(content_type):
        raise WebFetchFailure(
            "web_fetch_unsupported_type",
            "Web fetch supports HTML, plain text, JSON and XML pages.",
            status_code=status,
        )
    decoder = _BodyDecoder(response.headers.get("content-encoding", ""), status)

    # Keep the first MAX_RESPONSE_BYTES of the decoded body and stop reading there.
    raw = bytearray()
    try:
        async with aclosing(response.aiter_raw()) as chunks:
            async for chunk in chunks:
                raw.extend(decoder.decode(chunk, MAX_RESPONSE_BYTES + 1 - len(raw)))
                if len(raw) > MAX_RESPONSE_BYTES:
                    break
            else:
                raw.extend(decoder.flush(MAX_RESPONSE_BYTES + 1 - len(raw)))
    except zlib.error:
        raise WebFetchFailure(
            "web_fetch_invalid_encoding",
            "The server sent a damaged compressed body.",
            status_code=status,
        ) from None
    download_truncated = len(raw) > MAX_RESPONSE_BYTES
    del raw[MAX_RESPONSE_BYTES:]
    text = _decode_text(
        bytes(raw),
        response.charset_encoding,
        html=content_type in _HTML_TYPES,
        truncated=download_truncated,
    )

    title = ""
    if content_type in _HTML_TYPES:
        parser = _HtmlText(url)
        try:
            parser.feed(text)
            parser.close()
        except (AssertionError, ValueError):
            raise WebFetchFailure(
                "web_fetch_invalid_html",
                "The page's HTML could not be read.",
                status_code=status,
            ) from None
        title = " ".join("".join(parser.title).translate(_CONTROLS).split())[
            :MAX_TITLE_CHARS
        ]
        text = parser.text()
    text = text.translate(_CONTROLS).strip()
    if not text:
        raise WebFetchFailure(
            "web_fetch_no_text",
            "The page contained no readable text.",
            status_code=status,
        )
    body = text.encode("utf-8")
    return FetchedPage(
        str(url),
        status,
        content_type,
        title,
        body[:MAX_TEXT_BYTES].decode("utf-8", errors="ignore"),
        download_truncated or len(body) > MAX_TEXT_BYTES,
    )


async def fetch_page(
    url: httpx.URL, *, transport: httpx.AsyncBaseTransport | None = None,
    allow_redirect: Callable[[httpx.URL], bool] | None = None,
) -> FetchedPage:
    attempted = False
    try:
        with anyio.fail_after(FETCH_TIMEOUT_SECONDS):
            # Use the bare transport so there is no cookie jar, proxy, redirect handling, or client URL logging.
            async with transport or httpx.AsyncHTTPTransport(
                trust_env=False,
                limits=httpx.Limits(max_keepalive_connections=0),
            ) as connection:
                for hop in range(MAX_REDIRECTS + 1):
                    address = await _public_address(url)
                    request = httpx.Request(
                        "GET",
                        url.copy_with(host=address.compressed),
                        headers={
                            "Host": url.netloc.decode("ascii"),
                            "User-Agent": "Eidos-WebFetch/1.0",
                            "Accept": _ACCEPT,
                            "Accept-Encoding": "gzip, deflate",
                        },
                        # httpcore2 uses this name for both SNI and certificate verification.
                        extensions={"sni_hostname": url.raw_host.decode("ascii")},
                    )
                    attempted = True
                    response = await _send(connection, request)
                    response.request = request
                    async with aclosing(response):
                        if response.status_code not in _REDIRECT_STATUS:
                            return await _read_page(url, response)
                        if hop == MAX_REDIRECTS:
                            raise WebFetchFailure(
                                "web_fetch_too_many_redirects",
                                "The page exceeded the redirect limit.",
                            )
                        url = _redirect_target(url, response)
                        if allow_redirect is not None and not allow_redirect(url):
                            raise WebFetchFailure(
                                "web_fetch_redirect_requires_approval",
                                "The redirect needs a separate authorization. Fetch redirectUrl separately.",
                                status_code=response.status_code,
                                redirect_url=str(url),
                            )
    except (TimeoutError, httpx.TimeoutException):
        raise WebFetchFailure(
            "web_fetch_timeout",
            "The web fetch timed out.",
            request_attempted=attempted,
        ) from None
    except httpx.RequestError:
        raise WebFetchFailure(
            "web_fetch_network_error",
            "The public page could not be reached or read.",
            request_attempted=attempted,
        ) from None
    except WebFetchFailure as error:
        error.request_attempted = attempted
        raise
