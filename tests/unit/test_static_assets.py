from tests.support.runtime import WebAppTestCase


class StaticAssetTests(WebAppTestCase):
    async def test_webp_images_are_served_as_webp(self) -> None:
        for name in ("mascot-low-quality.webp", "mascot-too-long.webp"):
            with self.subTest(asset=name):
                response = await self.client.get("/brand/" + name)
                self.assertEqual(response.status, 200)
                self.assertEqual(response.content_type, "image/webp")
