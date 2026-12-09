"""Eidos command-line client: ``eidos exec`` and the interactive terminal.

The CLI is another protocol client of the Runtime, like Desktop. It starts the
Runtime as a stdio JSON-RPC child process and never imports ``eidos_runtime``,
so the Runtime's stdout stays protocol-only and the CLI starts quickly.
"""
