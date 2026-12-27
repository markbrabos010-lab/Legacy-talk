package com.legacytalk.app

import org.json.JSONObject
import java.net.URI

/**
 * Bridge contract (web -> native), agreed with the web/Worker owner:
 *
 *   window.LegacyAndroid.startScreenShare(JSON.stringify({
 *     serverCode,   // room code, e.g. "ABC234"
 *     channelId,    // voice channel id, e.g. "v1"
 *     memberId,     // the web member's id
 *     name,         // display name (native joins as "شاشة <name>")
 *     role,         // hint only, never trusted for permissions
 *     workerUrl,    // e.g. "https://legacy-talk-rtc.…workers.dev"
 *     sfuToken,     // short-lived room token from the web welcome (same device)
 *     trackName     // optional: "screen" (default, Worker v3 contract)
 *   })) -> Boolean  // true = native took over, false = web falls back to getDisplayMedia
 *   window.LegacyAndroid.stopScreenShare()
 *   window.LegacyAndroid.setCallActive(Boolean)
 *   window.LegacyAndroid.isScreenSharing() -> Boolean
 *
 * Native -> web: window.__legacyAndroidScreenState(state, message)
 *   state: "starting" | "sharing" | "stopped" | "denied" | "error"
 *
 * Native joins the room WebSocket as a companion member
 * id = memberId + "-screen", sending companionOf + companionToken in hello.
 * The Worker verifies the token (valid, same room, speak=true,
 * companionOf == token member) and grants screen-publish only.
 * Without that Worker check the companion still works when the server's
 * default role can speak (member), and fails cleanly for listen-only guests.
 */
data class ScreenContext(
    val serverCode: String,
    val channelId: String,
    val memberId: String,
    val name: String,
    val workerUrl: String,
    val sfuToken: String?,
    val trackName: String,
) {
    val companionId: String get() = "$memberId-screen"
    val companionName: String get() = "شاشة $name".take(24)

    fun toJson(): String = JSONObject()
        .put("serverCode", serverCode)
        .put("channelId", channelId)
        .put("memberId", memberId)
        .put("name", name)
        .put("workerUrl", workerUrl)
        .put("sfuToken", sfuToken ?: JSONObject.NULL)
        .put("trackName", trackName)
        .toString()

    companion object {
        const val DEFAULT_WORKER = "https://legacy-talk-rtc.aliyaser2000aa.workers.dev"
        private val ROOM = Regex("^[A-Za-z0-9-]{4,16}$")
        private val CHANNEL = Regex("^[A-Za-z0-9:_-]{1,40}$")
        private val MEMBER = Regex("^[^\\s]{1,64}$")

        fun parse(json: String): ScreenContext? = try {
            val o = JSONObject(json)
            val room = o.optString("serverCode").ifBlank { o.optString("room") }.trim().uppercase()
            val channel = o.optString("channelId").ifBlank { o.optString("channel") }.trim()
            val member = o.optString("memberId").trim()
            val name = o.optString("name").ifBlank { o.optString("memberName") }.trim().take(18)
                .ifBlank { "عضو" }
            val worker = o.optString("workerUrl").trim().trimEnd('/')
                .ifBlank { DEFAULT_WORKER }
            val token = o.optString("sfuToken").ifBlank { o.optString("token") }
                .ifBlank { o.optString("companionToken") }.trim()
                .takeIf { it.isNotEmpty() && it.length < 4096 }
            // Worker v3 contract: publish trackName "screen" and announce
            // tracks:["screen"]. "camera" remains accepted for older web builds.
            val track = o.optString("trackName").trim()
                .takeIf { it == "screen" || it == "camera" } ?: "screen"
            when {
                !ROOM.matches(room) -> null
                !CHANNEL.matches(channel) -> null
                !MEMBER.matches(member) -> null
                !isHttpsUrl(worker) -> null
                else -> ScreenContext(room, channel, member, name, worker, token, track)
            }
        } catch (_: Exception) {
            null
        }

        private fun isHttpsUrl(s: String): Boolean = try {
            val u = URI(s)
            u.scheme == "https" && !u.host.isNullOrBlank()
        } catch (_: Exception) {
            false
        }
    }
}

object UrlPolicy {
    const val APP_URL = "https://markbrabos010-lab.github.io/Legacy-talk/"
    private const val APP_HOST = "markbrabos010-lab.github.io"
    private const val APP_PATH = "/Legacy-talk"

    /** Only the Legacy Talk site itself stays inside the WebView. */
    fun isAppUrl(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        return try {
            val u = URI(url)
            u.scheme == "https" && u.host == APP_HOST &&
                (u.path == APP_PATH || u.path.startsWith("$APP_PATH/"))
        } catch (_: Exception) {
            false
        }
    }

    fun isExternalWeb(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        return try {
            val s = URI(url).scheme
            s == "http" || s == "https"
        } catch (_: Exception) {
            false
        }
    }

    /** legacytalk://join/CODE or …?join=CODE deep links -> start URL, else null. */
    fun joinUrlFromDeepLink(url: String?): String? {
        if (url.isNullOrBlank()) return null
        return try {
            val u = URI(url)
            val code = when {
                u.scheme == "legacytalk" && u.host == "join" ->
                    u.path.trim('/').uppercase()
                isAppUrl(url) -> u.query?.split('&')?.firstOrNull { it.startsWith("join=") }
                    ?.substringAfter('=')?.uppercase()
                else -> null
            }
            if (code != null && Regex("^[A-Z0-9-]{4,16}$").matches(code)) {
                "$APP_URL?join=$code"
            } else null
        } catch (_: Exception) {
            null
        }
    }
}

object CaptureSize {
    /** Scale the display down to a tablet-friendly capture size, even dimensions. */
    fun scale(width: Int, height: Int, maxWidth: Int = 1280, maxHeight: Int = 1280): Pair<Int, Int> {
        if (width <= 0 || height <= 0) return 1280 to 720
        val f = minOf(1.0, maxWidth.toDouble() / width, maxHeight.toDouble() / height)
        fun even(v: Double) = maxOf(320, (v.toInt() / 2) * 2)
        return even(width * f) to even(height * f)
    }
}

/** Decode (without verifying) the speak flag from a room token payload. */
fun tokenCanSpeak(token: String?): Boolean? {
    if (token.isNullOrBlank()) return null
    return try {
        val body = token.substringBefore('.')
        val padded = body.replace('-', '+').replace('_', '/')
            .let { it + "=".repeat((4 - it.length % 4) % 4) }
        val json = String(android.util.Base64.decode(padded, android.util.Base64.DEFAULT))
        JSONObject(json).optBoolean("speak", false)
    } catch (_: Exception) {
        null
    }
}
