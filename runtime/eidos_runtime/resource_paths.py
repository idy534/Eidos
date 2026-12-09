"""Product-owned location shared by installers and sandbox path protection."""
import os
from pathlib import Path


def managed_resource_directory() -> Path:
    return Path.home() / "Eidos" / "Resource"


def read_only_profile_directory(data_directory: Path | None = None) -> Path | None:
    """Return the read-only profile a headless Runtime borrows, or None.

    ``EIDOS_PROFILE_DIR`` names the user's main data directory when a CLI
    session keeps its own state elsewhere. The profile is never written, and it
    is ``None`` when it is the data directory itself, so Desktop is unchanged.
    """
    configured = os.environ.get("EIDOS_PROFILE_DIR")
    if not configured:
        return None
    profile = Path(configured).expanduser().resolve()
    if data_directory is None:
        data_directory = Path(os.environ.get("EIDOS_DATA_DIR") or Path.home() / ".eidos")
    if profile == data_directory.expanduser().resolve():
        return None
    return profile
