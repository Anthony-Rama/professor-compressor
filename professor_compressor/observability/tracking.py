"""Optional per-session diagnostic events for the operator dashboard."""

import logging

from ..config import Settings
from ..domain import UploadJob
from .store import EventStore

# Log name is part of the operations contract; this code came from application.py.
logger = logging.getLogger("professor_compressor.application")

# The placeholder used when Discord gives no server name; never stored.
UNKNOWN_SERVER = "Unknown server"


class SessionTracker:
    """Attach session identity to diagnostic events; never raises."""

    def __init__(self, settings: Settings, event_store: EventStore) -> None:
        self.settings = settings
        self.event_store = event_store

    def track(
        self,
        job: UploadJob,
        event: str,
        *,
        data: object = None,
        run_id: str = "",
        file_index: int = 0,
        source: str = "server",
        event_id: str = "",
    ) -> None:
        """Optional diagnostics never participate in application correctness."""
        try:
            self.event_store.record(
                job.diagnostic_id,
                job.diagnostic_reference,
                event,
                run_id=run_id or job.active_run_id,
                file_index=file_index,
                source=source,
                data=data,
                revision=self.settings.app_revision,
                user_key=self.event_store.pseudonym("user", job.user_id),
                guild_key=self.event_store.pseudonym("guild", job.guild_id),
                is_test=job.guild_id in self.settings.diagnostic_test_guild_ids,
                event_id=event_id,
            )
            if event == "created":
                self.event_store.remember_name("user", job.user_id, job.username)
                self.remember_server(job.guild_id, job.guild_name)
        except Exception:
            logger.warning("Optional session diagnostic could not be recorded")

    def remember_server(self, guild_id: int | None, name: str) -> None:
        """Record a server's current name for the operator view; never raises."""
        if guild_id is None or name == UNKNOWN_SERVER:
            return
        try:
            self.event_store.remember_name("guild", guild_id, name)
        except Exception:
            logger.warning("Optional server name could not be recorded")
