"""Bound the benchmark's live fetch tool to public HTTP(S) pages."""

import ipaddress
import socket
from time import monotonic

import httpx

_Client = httpx.Client
_MAX_BYTES = 2 * 1024 * 1024


def public_address(url):
    if (
        url.scheme not in ("http", "https") or not url.host or url.userinfo
        or (url.port is not None and url.port != (443 if url.scheme == "https" else 80))
    ):
        raise ValueError("网页抓取只支持公开 HTTP(S) 地址")
    addresses = socket.getaddrinfo(url.host, url.port or (443 if url.scheme == "https" else 80),
                                   family=socket.AF_INET, type=socket.SOCK_STREAM)
    for _, _, _, _, (raw_address, *_) in addresses:
        address = ipaddress.ip_address(raw_address)
        if address.is_global and not address.is_multicast and not address.is_reserved:
            return str(address)
    raise ValueError("网页抓取需要公开 IP 地址")


class PublicPageClient:
    """Keep the official mock's parsing and audit. Pin fetch connections after DNS checks."""

    def __init__(self, *, timeout, headers, **_):
        self.timeout = min(30.0, max(1.0, timeout))
        self.headers = {**headers, "Accept-Encoding": "identity"}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def get(self, url):
        deadline = monotonic() + self.timeout
        target = httpx.URL(url)
        for _ in range(6):
            pinned = target.copy_with(host=public_address(target))
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError("网页抓取超时")
            # A fresh connection binds TLS verification and Host to this hostname only.
            with _Client(timeout=remaining, trust_env=False) as client, client.stream(
                "GET", pinned, headers={**self.headers, "Host": target.netloc.decode("ascii")},
                extensions={"sni_hostname": target.host},
            ) as response:
                if response.is_redirect and "location" in response.headers:
                    target = target.join(response.headers["location"])
                    continue
                if response.status_code >= 400:
                    return httpx.Response(response.status_code)
                encoding = response.headers.get("content-encoding", "identity").lower()
                if encoding != "identity":
                    raise ValueError("网页返回了未请求的压缩格式")
                body = bytearray()
                for chunk in response.iter_bytes(chunk_size=64 * 1024):
                    if len(body) + len(chunk) > _MAX_BYTES or monotonic() >= deadline:
                        raise ValueError("网页超出抓取时间或大小限制")
                    body.extend(chunk)
                return httpx.Response(response.status_code, headers=response.headers, content=bytes(body))
        raise ValueError("网页重定向次数超出限制")
