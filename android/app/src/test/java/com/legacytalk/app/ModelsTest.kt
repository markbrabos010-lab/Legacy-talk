package com.legacytalk.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelsTest {

    @Test
    fun `parses the agreed bridge context`() {
        val ctx = ScreenContext.parse(
            """{"serverCode":"abc234","channelId":"v1","memberId":"m1","name":"علي",""" +
                """"role":"owner","workerUrl":"https://example.workers.dev/","sfuToken":"tok"}"""
        )!!
        assertEquals("ABC234", ctx.serverCode)
        assertEquals("v1", ctx.channelId)
        assertEquals("m1-screen", ctx.companionId)
        assertEquals("شاشة علي", ctx.companionName)
        assertEquals("https://example.workers.dev", ctx.workerUrl)
        assertEquals("tok", ctx.sfuToken)
        assertEquals("screen", ctx.trackName) // Worker v3 contract
    }

    @Test
    fun `trackName defaults to screen and rejects bogus names`() {
        val legacy = ScreenContext.parse(
            """{"serverCode":"ABC234","channelId":"v1","memberId":"m1","trackName":"camera"}"""
        )!!
        assertEquals("camera", legacy.trackName)
        val bogus = ScreenContext.parse(
            """{"serverCode":"ABC234","channelId":"v1","memberId":"m1","trackName":"mic"}"""
        )!!
        assertEquals("screen", bogus.trackName)
    }

    @Test
    fun `rejects invalid contexts so the web can fall back`() {
        assertNull(ScreenContext.parse("{}"))
        assertNull(ScreenContext.parse("""{"serverCode":"!!","channelId":"v1","memberId":"m1"}"""))
        assertNull(ScreenContext.parse("""{"serverCode":"ABC234","channelId":"","memberId":"m1"}"""))
        assertNull(ScreenContext.parse("""{"serverCode":"ABC234","channelId":"v1","memberId":"a b"}"""))
        assertNull(
            ScreenContext.parse(
                """{"serverCode":"ABC234","channelId":"v1","memberId":"m1","workerUrl":"http://insecure.example"}"""
            )
        )
        assertNull(ScreenContext.parse("not json"))
    }

    @Test
    fun `only the Legacy Talk site stays in the WebView`() {
        assertTrue(UrlPolicy.isAppUrl("https://markbrabos010-lab.github.io/Legacy-talk/"))
        assertTrue(UrlPolicy.isAppUrl("https://markbrabos010-lab.github.io/Legacy-talk/?join=ABC234"))
        assertFalse(UrlPolicy.isAppUrl("https://markbrabos010-lab.github.io/Other/"))
        assertFalse(UrlPolicy.isAppUrl("https://evil.example/Legacy-talk/"))
        assertFalse(UrlPolicy.isAppUrl("http://markbrabos010-lab.github.io/Legacy-talk/"))
        assertTrue(UrlPolicy.isExternalWeb("https://example.com/x"))
        assertFalse(UrlPolicy.isExternalWeb("javascript:alert(1)"))
    }

    @Test
    fun `deep links become join URLs`() {
        assertEquals(
            "https://markbrabos010-lab.github.io/Legacy-talk/?join=ABC234",
            UrlPolicy.joinUrlFromDeepLink("legacytalk://join/abc234")
        )
        assertNull(UrlPolicy.joinUrlFromDeepLink("legacytalk://join/!!"))
        assertNull(UrlPolicy.joinUrlFromDeepLink("https://example.com/?join=ABC234"))
    }

    @Test
    fun `capture size is scaled down with even dimensions`() {
        assertEquals(1280 to 800, CaptureSize.scale(2560, 1600))
        assertEquals(800 to 1280, CaptureSize.scale(1600, 2560))
        assertEquals(576 to 1280, CaptureSize.scale(1080, 2400))
        assertEquals(1280 to 720, CaptureSize.scale(0, 0))
    }
}
