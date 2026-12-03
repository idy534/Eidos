from contextlib import nullcontext
from unittest import TestCase
from unittest.mock import Mock, patch

import httpx

from public_web import PublicPageClient


class PublicPageClientTests(TestCase):
    def test_pins_connection_to_resolved_public_address_and_preserves_hostname(self):
        client = Mock()
        client.stream.return_value = nullcontext(httpx.Response(200, content=b"public page"))
        with patch("public_web.public_address", return_value="93.184.216.34"), patch(
            "public_web._Client", return_value=nullcontext(client),
        ) as transport:
            result = PublicPageClient(timeout=10, headers={}).get("https://source.example/article?q=eval")

        self.assertEqual(result.text, "public page")
        _, (_, destination), options = client.stream.mock_calls[0]
        self.assertEqual(str(destination), "https://93.184.216.34/article?q=eval")
        self.assertEqual(options["headers"]["Host"], "source.example")
        self.assertEqual(options["extensions"]["sni_hostname"], "source.example")
        self.assertFalse(transport.call_args.kwargs["trust_env"])

    def test_rechecks_redirect_destination_before_opening_a_connection(self):
        client = Mock()
        client.stream.return_value = nullcontext(
            httpx.Response(302, headers={"location": "http://127.0.0.1/internal"}),
        )
        public = [(None, None, None, None, ("93.184.216.34", 443))]
        private = [(None, None, None, None, ("127.0.0.1", 80))]
        with patch("public_web.socket.getaddrinfo", side_effect=[public, private]), patch(
            "public_web._Client", return_value=nullcontext(client),
        ):
            with self.assertRaises(ValueError):
                PublicPageClient(timeout=10, headers={}).get("https://source.example/")

        self.assertEqual(client.stream.call_count, 1)
