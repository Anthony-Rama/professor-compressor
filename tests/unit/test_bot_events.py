from unittest.mock import Mock, patch

from tests.support.runtime import RuntimeTestCase


class GuildEventTests(RuntimeTestCase):
    async def test_join_event_schedules_notification(self) -> None:
        guild = Mock(name="guild")
        guild.name = "Test Server"
        guild.id = 123
        guild.member_count = 42

        with (
            patch.object(self.runtime.alerts, "schedule") as schedule_alert,
            patch.object(self.runtime.dsc_stats, "schedule_update") as schedule_stats,
        ):
            await self.runtime.guild_events.on_guild_join(guild)

        schedule_alert.assert_called_once()
        schedule_stats.assert_called_once_with()
        self.assertIn("installed", schedule_alert.call_args.args[0])

    async def test_server_names_are_recorded_on_connect_join_and_rename(self) -> None:
        guild = Mock(name="guild")
        guild.name = "Test Server"
        guild.id = 123
        guild.member_count = 42
        renamed = Mock(name="renamed")
        renamed.name = "Renamed Server"
        renamed.id = 123
        unchanged = Mock(name="unchanged")
        unchanged.name = "Test Server"
        unchanged.id = 123

        with (
            patch.object(self.runtime.tracker, "remember_server") as remember,
            patch.object(self.runtime.alerts, "schedule"),
            patch.object(self.runtime.dsc_stats, "schedule_update"),
        ):
            await self.runtime.guild_events.on_guild_available(guild)
            await self.runtime.guild_events.on_guild_join(guild)
            await self.runtime.guild_events.on_guild_update(guild, unchanged)
            await self.runtime.guild_events.on_guild_update(guild, renamed)

        self.assertEqual(
            [call.args for call in remember.call_args_list],
            [(123, "Test Server"), (123, "Test Server"), (123, "Renamed Server")],
        )
