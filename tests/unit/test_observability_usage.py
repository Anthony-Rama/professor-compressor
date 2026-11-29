import sqlite3
import time
import uuid
from unittest.mock import Mock

from professor_compressor.config import Settings
from professor_compressor.domain import UploadJob
from professor_compressor.observability.store import NAME_GRACE_SECONDS
from professor_compressor.observability.tracking import SessionTracker
from tests.support.observability import EventStoreTestCase


class UsageTests(EventStoreTestCase):
    def add_session(self, user: int, guild: int, *, delivered: bool, is_test=False):
        session = uuid.uuid4().hex
        reference = "PC-" + session[:12].upper()
        keys = {
            "user_key": self.store.pseudonym("user", user),
            "guild_key": self.store.pseudonym("guild", guild),
            "is_test": is_test,
        }
        self.store.record(session, reference, "created", **keys)
        if delivered:
            self.store.record(
                session, reference, "delivered", data={"files": 2}, **keys
            )
        return reference

    def usage(self, **kwargs):
        self.store._queue.join()
        return self.store.query(**kwargs)["usage"]

    def names(self):
        with sqlite3.connect(self.store.path) as connection:
            return dict(connection.execute("SELECT discord_id, name FROM names"))

    def test_top_servers_and_users_are_ranked_with_their_names(self):
        self.store.remember_name("guild", 10, "Busy Server")
        self.store.remember_name("user", 1, "regular")
        self.add_session(1, 10, delivered=True)
        self.add_session(1, 10, delivered=True)
        self.add_session(2, 10, delivered=False)
        latest = self.add_session(1, 20, delivered=False)
        self.add_session(3, 20, delivered=True)

        usage = self.usage()

        busy, quiet = usage["servers"]
        self.assertEqual(busy["name"], "Busy Server")
        self.assertEqual(busy["discord_id"], "10")
        self.assertEqual(
            (busy["sessions"], busy["delivered"], busy["files"], busy["users"]),
            (3, 2, 4, 2),
        )
        self.assertIsNone(quiet["name"])
        self.assertEqual(quiet["key"], self.store.pseudonym("guild", 20))
        regular = usage["users"][0]
        self.assertEqual(regular["name"], "regular")
        self.assertEqual((regular["sessions"], regular["servers"]), (3, 2))
        self.assertEqual(regular["latest_reference"], latest)
        self.assertIsNone(regular["latest_server"])
        self.assertNotIn("other_key", regular)

    def test_user_row_names_the_server_of_the_latest_session(self):
        self.store.remember_name("guild", 20, "Second Server")
        self.add_session(1, 10, delivered=True)
        self.add_session(1, 20, delivered=False)
        self.assertEqual(self.usage()["users"][0]["latest_server"], "Second Server")

    def test_usage_follows_the_test_server_filter(self):
        self.add_session(1, 99, delivered=True, is_test=True)
        self.assertEqual(self.usage()["servers"], [])
        self.assertEqual(len(self.usage(include_tests=True)["servers"]), 1)

    def test_latest_name_wins_and_blank_or_unknown_names_are_ignored(self):
        self.store.remember_name("guild", 10, "Old   name")
        self.store.remember_name("guild", 10, "New name")
        self.store.remember_name("user", 1, "   ")
        self.store.remember_name("user", None, "nobody")
        self.store.remember_name("channel", 5, "not allowed")
        self.store._queue.join()
        self.assertEqual(self.names(), {"10": "New name"})

    def test_names_are_pruned_once_no_retained_session_refers_to_them(self):
        self.store.remember_name("guild", 10, "Kept")
        self.store.remember_name("guild", 30, "Recent")
        self.store.remember_name("guild", 40, "Gone")
        self.add_session(1, 10, delivered=True)
        self.store._queue.join()
        with sqlite3.connect(self.store.path) as connection:
            old = time.time() - NAME_GRACE_SECONDS - 1
            connection.execute(
                "UPDATE names SET updated=? WHERE discord_id IN ('10','40')", (old,)
            )
            connection.commit()
            self.store._prune(connection)
            connection.commit()
        self.assertEqual(self.names(), {"10": "Kept", "30": "Recent"})


class TrackerNameTests(EventStoreTestCase):
    def test_created_session_records_user_and_server_names(self):
        store = Mock(pseudonym=Mock(return_value="0" * 32))
        tracker = SessionTracker(Settings(discord_token=""), store)
        job = UploadJob(
            "token",
            1,
            2,
            time.time(),
            0,
            None,
            guild_id=10,
            guild_name="Busy Server",
            username="regular",
        )
        tracker.track(job, "opened")
        store.remember_name.assert_not_called()
        tracker.track(job, "created")
        store.remember_name.assert_any_call("user", 1, "regular")
        store.remember_name.assert_any_call("guild", 10, "Busy Server")

    def test_placeholder_and_missing_server_names_are_not_recorded(self):
        store = Mock()
        tracker = SessionTracker(Settings(discord_token=""), store)
        tracker.remember_server(10, "Unknown server")
        tracker.remember_server(None, "Direct message")
        store.remember_name.assert_not_called()
