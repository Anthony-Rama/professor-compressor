from aiohttp import web_fileresponse

from tests.support.runtime import WebAppTestCase


class StaticAssetTests(WebAppTestCase):
    def setUp(self) -> None:
        super().setUp()
        # Reproduce Python 3.11, whose type table has no .webp entry.
        for table in web_fileresponse.CONTENT_TYPES.types_map:
            removed = table.pop(".webp", None)
            if removed:
                self.addCleanup(table.__setitem__, ".webp", removed)

    async def test_webp_images_are_served_as_webp(self) -> None:
        for name in ("mascot-low-quality.webp", "mascot-too-long.webp"):
            with self.subTest(asset=name):
                response = await self.client.get("/brand/" + name)
                self.assertEqual(response.status, 200)
                self.assertEqual(response.content_type, "image/webp")
