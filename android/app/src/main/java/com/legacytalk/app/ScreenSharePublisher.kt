package com.legacytalk.app

import android.content.Context
import android.content.Intent
import android.media.projection.MediaProjection
import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpTransceiver
import org.webrtc.ScreenCapturerAndroid
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoSource
import org.webrtc.VideoTrack
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Publishes the device screen as a native WebRTC track into the same
 * Cloudflare SFU room/channel the web app is in.
 *
 * Path: MediaProjection -> ScreenCapturerAndroid -> PeerConnection (sendonly)
 *       -> Worker /sfu/session + /tracks (trackName "screen", Worker v3)
 *       -> companion-member WebSocket announces voice-state
 *          {chan, tracks:["screen"], sfuSession, epoch} so every web client
 *          subscribes to it exactly like a web screen share.
 */
class ScreenSharePublisher(
    private val appContext: Context,
    private val ctx: ScreenContext,
    private val projectionResultCode: Int,
    private val projectionData: Intent,
    private val captureWidth: Int,
    private val captureHeight: Int,
    private val listener: (state: String, message: String) -> Unit,
) {
    companion object {
        private const val TAG = "LegacyScreen"
        @Volatile private var factoryInit = false
    }

    private val http = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .build()
    private val executor = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var stopping = false
    @Volatile private var sharing = false
    @Volatile private var published = false
    private var ws: WebSocket? = null
    private var token: String? = ctx.sfuToken
    private var reconnects = 0

    private var eglBase: EglBase? = null
    private var factory: PeerConnectionFactory? = null
    private var videoSource: VideoSource? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var helper: SurfaceTextureHelper? = null
    private var pc: PeerConnection? = null
    private var sessionId: String? = null
    private var mid: String? = null
    private val epoch = UUID.randomUUID().toString().take(12)
    @Volatile private var iceLatch: CountDownLatch? = null

    fun start() {
        listener("starting", "جارٍ بدء مشاركة الشاشة…")
        connectWs()
    }

    val isSharing: Boolean get() = sharing

    // ---- Room WebSocket (companion member) ----

    private fun connectWs() {
        val url = ctx.workerUrl.replaceFirst("https://", "wss://") + "/room/" + ctx.serverCode
        val request = Request.Builder().url(url).build()
        ws = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val me = JSONObject()
                    .put("id", ctx.companionId)
                    .put("name", ctx.companionName)
                    .put("color", "#3ec6a7")
                    .put("status", "يشارك الشاشة")
                    .put("presence", "on")
                val hello = JSONObject()
                    .put("t", "hello")
                    .put("me", me)
                    .put("companionOf", ctx.memberId)
                // Short-lived room token (same device) so the Worker can verify
                // this companion belongs to a member who may speak. Never stored.
                token?.let { hello.put("companionToken", it) }
                webSocket.send(hello.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val data = try { JSONObject(text) } catch (_: Exception) { return }
                when (data.optString("t")) {
                    "welcome" -> {
                        // Prefer the fresh companion token (speak=true, verified
                        // by the Worker) over the web token we arrived with.
                        data.optString("token").ifBlank { null }?.let { token = it }
                        reconnects = 0
                        if (!published && !stopping) {
                            executor.execute { publish() }
                        } else if (sharing) {
                            announce() // re-announce after a reconnect
                        }
                    }
                    "error" -> fail(when (data.optString("text")) {
                        "companion-guest" -> "أنت ضيف بهذه الهوية: استماع فقط — اطلب من المالك ترقيتك لعضو أو تفعيل تكلم الضيوف، أو استعد هويتك من الإعدادات ← نقل الهوية"
                        "companion-no-token", "companion-bad-token" -> "انتهت جلسة السيرفر — اطلع من القناة الصوتية وادخلها من جديد، بعدين شارك الشاشة"
                        "companion-mismatch" -> "هوية المشاركة لا تطابق عضويتك في السيرفر — أعد فتح السيرفر وحاول مجدداً"
                        "no-server" -> "ما لقينا هذا السيرفر — تأكد أنك داخل السيرفر الصحيح وحاول مجدداً"
                        else -> "ما قدرنا ندخل السيرفر لمشاركة الشاشة — تأكد أنك داخل السيرفر وحاول مجدداً"
                    })
                    "toast" -> {
                        val msg = data.optString("text")
                        if (msg.isNotBlank() && !sharing) fail(msg)
                    }
                    "kick" -> if (data.optString("id") == ctx.companionId) {
                        stopInternal("stopped", "أُوقفت مشاركة الشاشة من المشرفين")
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.w(TAG, "ws failure", t)
                onWsDropped()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                onWsDropped()
            }
        })
    }

    private fun onWsDropped() {
        if (stopping) return
        if (sharing && reconnects < 5) {
            reconnects++
            // Media keeps flowing to the SFU; only the announcement socket
            // needs to come back so new joiners can find the screen track.
            main.postDelayed({ if (!stopping) connectWs() }, 2000L * reconnects)
        } else if (!published) {
            fail("انقطع الاتصال بالسيرفر قبل بدء مشاركة الشاشة — تحقق من الإنترنت وحاول مجدداً")
        }
    }

    private fun announce() {
        val msg = JSONObject()
            .put("t", "voice-state")
            .put("from", ctx.companionId)
            .put("chan", ctx.channelId)
            .put("micOn", false)
            .put("camOn", true)
            .put("sfuSession", sessionId ?: JSONObject.NULL)
            .put("tracks", JSONArray().put("screen"))
            .put("epoch", epoch)
        ws?.send(msg.toString())
    }

    // ---- SFU publish ----

    private fun api(path: String, method: String, body: JSONObject?): JSONObject {
        val builder = Request.Builder()
            .url(ctx.workerUrl + path)
            .header("Authorization", "Bearer " + (token ?: ""))
        when (method) {
            "POST" -> builder.post((body?.toString() ?: "{}").toRequestBody("application/json".toMediaType()))
            "PUT" -> builder.put((body?.toString() ?: "{}").toRequestBody("application/json".toMediaType()))
        }
        http.newCall(builder.build()).execute().use { resp ->
            val text = resp.body?.string() ?: "{}"
            val json = try { JSONObject(text) } catch (_: Exception) { JSONObject() }
            if (!resp.isSuccessful) {
                val detail = json.optString("text").ifBlank { "HTTP ${resp.code}" }
                throw IllegalStateException(detail)
            }
            return json
        }
    }

    private fun iceServers(): List<PeerConnection.IceServer> {
        val fallback = listOf(
            PeerConnection.IceServer.builder("stun:stun.cloudflare.com:3478").createIceServer()
        )
        return try {
            val arr = api("/ice", "POST", JSONObject()).optJSONArray("iceServers") ?: return fallback
            val out = mutableListOf<PeerConnection.IceServer>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val urls = mutableListOf<String>()
                when (val u = o.opt("urls")) {
                    is String -> urls.add(u)
                    is JSONArray -> for (j in 0 until u.length()) urls.add(u.optString(j))
                }
                if (urls.isEmpty()) continue
                val b = PeerConnection.IceServer.builder(urls)
                o.optString("username").takeIf { it.isNotEmpty() }?.let { b.setUsername(it) }
                o.optString("credential").takeIf { it.isNotEmpty() }?.let { b.setPassword(it) }
                out.add(b.createIceServer())
            }
            out.ifEmpty { fallback }
        } catch (e: Exception) {
            Log.w(TAG, "ice fetch failed, using STUN fallback", e)
            fallback
        }
    }

    private fun publish() {
        try {
            if (tokenCanSpeak(token) == false) {
                fail("رتبتك استماع فقط، فما تقدر تشارك الشاشة — اطلب من المشرف يفعّل تكلم الضيوف أو يرفع رتبتك")
                return
            }
            if (!factoryInit) {
                PeerConnectionFactory.initialize(
                    PeerConnectionFactory.InitializationOptions.builder(appContext)
                        .createInitializationOptions()
                )
                factoryInit = true
            }
            val egl = EglBase.create().also { eglBase = it }
            val fac = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
                .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
                .createPeerConnectionFactory()
                .also { factory = it }

            val source = fac.createVideoSource(true).also { videoSource = it }
            val cap = ScreenCapturerAndroid(projectionData, object : MediaProjection.Callback() {
                override fun onStop() {
                    // User stopped capture from the system UI / another app took over.
                    stopInternal("stopped", "أُوقفت مشاركة الشاشة")
                }
            }).also { capturer = it }
            val h = SurfaceTextureHelper.create("LegacyScreenCapture", egl.eglBaseContext)
                .also { helper = it }
            cap.initialize(h, appContext, source.capturerObserver)
            cap.startCapture(captureWidth, captureHeight, 15)

            val track: VideoTrack = fac.createVideoTrack("screen0", source)
            track.setEnabled(true)

            val config = PeerConnection.RTCConfiguration(iceServers()).apply {
                bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
                sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            }
            val peer = fac.createPeerConnection(config, object : PeerConnection.Observer {
                override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
                    if (state == PeerConnection.IceGatheringState.COMPLETE) iceLatch?.countDown()
                }
                override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                    Log.i(TAG, "ice state: $state")
                    if (state == PeerConnection.IceConnectionState.FAILED && !stopping) {
                        fail("انقطع اتصال مشاركة الشاشة — تحقق من الإنترنت وشارك من جديد")
                    }
                }
                override fun onSignalingChange(s: PeerConnection.SignalingState?) {}
                override fun onIceConnectionReceivingChange(b: Boolean) {}
                override fun onIceCandidatesRemoved(c: Array<out IceCandidate>?) {}
                override fun onIceCandidate(c: IceCandidate?) {}
                override fun onAddStream(s: MediaStream?) {}
                override fun onRemoveStream(s: MediaStream?) {}
                override fun onDataChannel(d: org.webrtc.DataChannel?) {}
                override fun onRenegotiationNeeded() {}
                override fun onAddTrack(r: RtpReceiver?, streams: Array<out MediaStream>?) {}
            }) ?: throw IllegalStateException("تعذّر إنشاء اتصال WebRTC")
            pc = peer

            val transceiver = peer.addTransceiver(
                track,
                RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_ONLY)
            )
            try {
                val params = transceiver.sender.parameters
                params.encodings.forEach {
                    it.maxBitrateBps = 1_800_000
                    it.maxFramerate = 15
                }
                params.degradationPreference =
                    org.webrtc.RtpParameters.DegradationPreference.MAINTAIN_RESOLUTION
                transceiver.sender.parameters = params
            } catch (e: Exception) {
                Log.w(TAG, "sender params", e)
            }

            val sess = api("/sfu/session", "POST", JSONObject())
            val sid = sess.optString("sessionId").ifBlank {
                throw IllegalStateException("الخادم ما أعطى جلسة مشاركة — حاول مجدداً")
            }
            sessionId = sid

            val offer = createOffer(peer)
            setLocal(peer, offer)
            iceLatch = CountDownLatch(1)
            if (peer.iceGatheringState() != PeerConnection.IceGatheringState.COMPLETE) {
                iceLatch?.await(3, TimeUnit.SECONDS)
            }
            mid = transceiver.mid ?: "0"

            val body = JSONObject()
                .put("sessionDescription", JSONObject()
                    .put("type", "offer")
                    .put("sdp", peer.localDescription.description))
                .put("tracks", JSONArray().put(JSONObject()
                    .put("location", "local")
                    .put("mid", mid)
                    .put("trackName", ctx.trackName)))
            val res = api("/sfu/session/$sid/tracks", "POST", body)
            val tracks = res.optJSONArray("tracks")
            val err = tracks?.optJSONObject(0)?.optString("errorCode").orEmpty()
            if (err.isNotEmpty()) {
                throw IllegalStateException(
                    if (err.contains("forbidden", true)) {
                        "رتبتك ما تسمح بمشاركة الشاشة في هذا السيرفر"
                    } else "رفض الخادم مسار الشاشة ($err) — حاول مجدداً"
                )
            }
            val answer = res.optJSONObject("sessionDescription")
                ?: throw IllegalStateException("الخادم ما رد على عرض المشاركة — حاول مجدداً")
            setRemote(peer, SessionDescription(
                SessionDescription.Type.fromCanonicalForm(answer.optString("type", "answer")),
                answer.optString("sdp")
            ))

            published = true
            sharing = true
            announce()
            listener("sharing", "تشارك شاشتك الآن — يقدرون يشوفونها في القناة الصوتية")
            Log.i(TAG, "screen published session=$sid mid=$mid track=${ctx.trackName}")
        } catch (e: Exception) {
            Log.e(TAG, "publish failed", e)
            fail(e.message?.takeIf { it.isNotBlank() }
                ?: "تعذّر بدء مشاركة الشاشة — تحقق من الإنترنت وحاول مجدداً")
        }
    }

    private fun createOffer(peer: PeerConnection): SessionDescription {
        val latch = CountDownLatch(1)
        var result: SessionDescription? = null
        var error: String? = null
        peer.createOffer(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription?) { result = sdp; latch.countDown() }
            override fun onCreateFailure(e: String?) { error = e; latch.countDown() }
            override fun onSetSuccess() {}
            override fun onSetFailure(e: String?) {}
        }, MediaConstraints())
        latch.await(10, TimeUnit.SECONDS)
        return result ?: throw IllegalStateException("تعذّر تجهيز عرض المشاركة ${error ?: ""}".trim())
    }

    private fun setLocal(peer: PeerConnection, sdp: SessionDescription) =
        awaitSdp { peer.setLocalDescription(it, sdp) }

    private fun setRemote(peer: PeerConnection, sdp: SessionDescription) =
        awaitSdp { peer.setRemoteDescription(it, sdp) }

    private fun awaitSdp(block: (SdpObserver) -> Unit) {
        val latch = CountDownLatch(1)
        var error: String? = null
        block(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription?) {}
            override fun onCreateFailure(e: String?) {}
            override fun onSetSuccess() { latch.countDown() }
            override fun onSetFailure(e: String?) { error = e; latch.countDown() }
        })
        latch.await(10, TimeUnit.SECONDS)
        error?.let { throw IllegalStateException("خطأ في إعداد الاتصال: $it") }
    }

    // ---- Stop / cleanup ----

    fun stop(reason: String = "user") {
        stopInternal("stopped", if (reason == "leave") "أُوقفت مشاركة الشاشة" else "أوقفت مشاركة الشاشة")
    }

    private fun fail(message: String) = stopInternal("error", message)

    @Synchronized
    private fun stopInternal(state: String, message: String) {
        if (stopping) return
        stopping = true
        val wasSharing = sharing
        sharing = false
        executor.execute {
            try {
                if (wasSharing || published) {
                    try {
                        ws?.send(JSONObject()
                            .put("t", "voice-state")
                            .put("from", ctx.companionId)
                            .put("chan", JSONObject.NULL)
                            .put("micOn", false).put("camOn", false)
                            .put("sfuSession", JSONObject.NULL)
                            .put("tracks", JSONArray())
                            .put("epoch", JSONObject.NULL)
                            .toString())
                    } catch (_: Exception) {}
                    sessionId?.let { sid ->
                        try {
                            api("/sfu/session/$sid/close", "PUT", JSONObject()
                                .put("tracks", JSONArray().put(JSONObject().put("mid", mid ?: "0")))
                                .put("force", true))
                        } catch (e: Exception) {
                            Log.w(TAG, "sfu close", e)
                        }
                    }
                }
            } finally {
                try { capturer?.stopCapture() } catch (_: Exception) {}
                try { capturer?.dispose() } catch (_: Exception) {}
                try { pc?.close() } catch (_: Exception) {}
                try { videoSource?.dispose() } catch (_: Exception) {}
                try { helper?.dispose() } catch (_: Exception) {}
                try { factory?.dispose() } catch (_: Exception) {}
                try { eglBase?.release() } catch (_: Exception) {}
                try { ws?.close(1000, "screen share ended") } catch (_: Exception) {}
                listener(state, message)
            }
        }
    }
}
