from __future__ import annotations

from contextlib import aclosing
from dataclasses import dataclass
from html.parser import HTMLParser
from ipaddress import IPv4Address, IPv6Address, ip_address, ip_network
import re
import socket
from typing import Protocol, cast
from urllib.parse import urlsplit

import anyio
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
_TEXT_TYPES = _HTML_TYPES | {"text/plain", "text/markdown", "text/x-markdown"}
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
_SKIP_ELEMENTS = {"script", "style", "template", "noscript", "iframe", "object", "svg"}
_VOID_ELEMENTS = set(
    "area base br col embed hr img input link meta param source track wbr".split()
)
_BLOCK_ELEMENTS = set(
    "article aside blockquote br dd div dl dt footer h1 h2 h3 h4 h5 h6 header hr li main nav p pre section table td th tr".split()
)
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
        uncertain: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.redirect_url = redirect_url
        self.uncertain = uncertain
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
    if target.origin != url.origin:
        raise WebFetchFailure(
            "web_fetch_cross_origin_redirect",
            "The page redirects to a different origin. Fetch redirectUrl separately if authorized.",
            status_code=response.status_code,
            redirect_url=str(target),
        )
    return target


class _HtmlText(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.title: list[str] = []
        self.body: list[str] = []
        self._in_head = False
        self._in_title = False
        self._skip_tag: str | None = None
        self._skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self._skip_tag is not None:
            self._skip_depth += tag == self._skip_tag
        elif tag == "head":
            self._in_head = True
        elif tag == "body":
            self._in_head = False
        elif tag == "title":
            self._in_title = True
        elif tag in _SKIP_ELEMENTS or any(
            name == "hidden" or (name == "aria-hidden" and value == "true")
            for name, value in attrs
        ):
            if tag not in _VOID_ELEMENTS:
                self._skip_tag = tag
                self._skip_depth = 1
        elif not self._in_head and tag in _BLOCK_ELEMENTS:
            self.body.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if self._skip_tag is not None:
            if tag == self._skip_tag:
                self._skip_depth -= 1
                if self._skip_depth == 0:
                    self._skip_tag = None
        elif tag == "head":
            self._in_head = False
            self._in_title = False
        elif tag == "title":
            self._in_title = False
        elif not self._in_head and tag in _BLOCK_ELEMENTS:
            self.body.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_tag is None:
            if self._in_title:
                self.title.append(data)
            elif not self._in_head:
                self.body.append(data)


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
    if content_type not in _TEXT_TYPES:
        raise WebFetchFailure(
            "web_fetch_unsupported_type",
            "Web fetch supports HTML and plain text pages.",
            status_code=status,
        )
    if (
        response.headers.get("content-encoding", "identity").strip().lower()
        != "identity"
    ):
        raise WebFetchFailure(
            "web_fetch_unsupported_encoding",
            "The server sent an unsupported content encoding.",
            status_code=status,
        )

    raw = bytearray()
    async with aclosing(response.aiter_raw()) as chunks:
        async for chunk in chunks:
            if len(raw) + len(chunk) > MAX_RESPONSE_BYTES:
                raise WebFetchFailure(
                    "web_fetch_response_too_large",
                    "The page exceeded the 2 MiB download limit.",
                    status_code=status,
                )
            raw.extend(chunk)
    try:
        text = raw.decode(response.charset_encoding or "utf-8-sig", errors="replace")
    except (LookupError, UnicodeError):
        text = raw.decode("utf-8-sig", errors="replace")

    title = ""
    if content_type in _HTML_TYPES:
        parser = _HtmlText()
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
        text = "".join(parser.body)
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
        len(body) > MAX_TEXT_BYTES,
    )


async def fetch_page(
    url: httpx.URL, *, transport: httpx.AsyncBaseTransport | None = None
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
                            "Accept": ", ".join(sorted(_TEXT_TYPES)),
                            "Accept-Encoding": "identity",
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
    except (TimeoutError, httpx.TimeoutException):
        raise WebFetchFailure(
            "web_fetch_timeout",
            "The web fetch timed out.",
            request_attempted=attempted,
            uncertain=attempted,
        ) from None
    except httpx.RequestError:
        raise WebFetchFailure(
            "web_fetch_network_error",
            "The public page could not be reached or read.",
            request_attempted=attempted,
            uncertain=attempted,
        ) from None
    except WebFetchFailure as error:
        error.request_attempted = attempted
        raise
