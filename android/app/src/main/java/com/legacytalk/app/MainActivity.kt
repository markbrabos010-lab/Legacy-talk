package com.legacytalk.app

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.provider.Settings
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.io.File

/**
 * Legacy Talk Android shell: a hardened WebView around the deployed site,
 * plus the native pieces a WebView cannot do (screen capture, foreground
 * call service, runtime permissions, file picker).
 *
 * Design notes (mobile_app_designer / accessibility / ux-copy):
 *  - Splash keeps the web identity (#0e1420 + teal #3ec6a7), one clear
 *    hierarchy: icon, name, one-line promise, progress. Error state says
 *    what happened + what to do, with a 52dp retry target.
 *  - Permission rationale is shown before the system prompt, in plain
 *    Arabic, with verb-labelled buttons.
 *  - The WebView is never paused on backgrounding: pausing timers would
 *    kill the voice WebSocket. The foreground service is the contract
 *    with the user that a call/share is running.
 */
class MainActivity : Activity() {

    companion object {
        private const val TAG = "LegacyTalk"
        private const val REQ_PERMISSIONS = 101
        private const val REQ_NOTIFICATION = 102
        private const val REQ_PROJECTION = 103
        private const val REQ_FILE = 104
    }

    private lateinit var webView: WebView
    private lateinit var splash: LinearLayout
    private lateinit var splashStatus: TextView
    private lateinit var splashProgress: ProgressBar
    private lateinit var retryButton: Button
    private var pageLoaded = false

    private var pendingPermissionRequest: PermissionRequest? = null
    private var pendingScreenContext: ScreenContext? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var cameraCaptureUri: Uri? = null

    // ---- Activity result request codes (no AndroidX: keeps the APK small
    // and lets the manual toolchain build it without Gradle) ----
    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQ_PERMISSIONS) return
        val request = pendingPermissionRequest
        pendingPermissionRequest = null
        if (request == null) return
        val results = permissions.indices.associate {
            permissions[it] to (grantResults.getOrNull(it) == PackageManager.PERMISSION_GRANTED)
        }
        grantWebPermissions(request, results)
    }

    @Deprecated("Kept dependency-free on purpose; see Codes above")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQ_PROJECTION -> {
                val ctx = pendingScreenContext
                pendingScreenContext = null
                if (resultCode == RESULT_OK && data != null && ctx != null) {
                    val intent = Intent(this, ScreenShareService::class.java)
                        .putExtra(ScreenShareService.EXTRA_CONTEXT, ctx.toJson())
                        .putExtra(ScreenShareService.EXTRA_RESULT_CODE, resultCode)
                        .putExtra(ScreenShareService.EXTRA_DATA, data)
                    try {
                        startForegroundService(intent)
                    } catch (e: Exception) {
                        Log.e(TAG, "screen service start failed", e)
                        pushScreenState("error", "النظام رفض بدء مشاركة الشاشة — أعد فتح التطبيق وحاول مجدداً")
                    }
                } else {
                    pushScreenState("denied", "ألغيت إذن مشاركة الشاشة، فما بدأت المشاركة. اضغط «شاشة» واسمح إذا غيّرت رأيك")
                }
            }
            REQ_FILE -> {
                val callback = fileCallback
                fileCallback = null
                if (callback == null) return
                if (resultCode != RESULT_OK) {
                    callback.onReceiveValue(null)
                    cameraCaptureUri = null
                    return
                }
                val uris = mutableListOf<Uri>()
                data?.clipData?.let { clip ->
                    for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let { uris.add(it) }
                }
                if (uris.isEmpty()) data?.data?.let { uris.add(it) }
                if (uris.isEmpty()) cameraCaptureUri?.let { uris.add(it) }
                cameraCaptureUri = null
                callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
            }
        }
    }

    // ---- Lifecycle ----

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Notify.ensureChannels(this)
        buildUi()
        setupWebView()

        ScreenShareState.listener = { state, message ->
            runOnUiThread { pushScreenState(state, message) }
        }
        CallControl.endCallListener = {
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.__lt && window.__lt.leaveVoice && window.__lt.leaveVoice()", null
                )
                CallService.stop(this)
            }
        }

        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT
            ) { handleBack() }
        }

        val startUrl = UrlPolicy.joinUrlFromDeepLink(intent?.dataString) ?: UrlPolicy.APP_URL
        if (savedInstanceState != null && webView.restoreState(savedInstanceState) != null) {
            hideSplash()
        } else {
            webView.loadUrl(startUrl)
        }
    }

    private fun handleBack() {
        if (webView.canGoBack()) webView.goBack() else finish()
    }

    @Deprecated("Pre-33 fallback; 33+ uses OnBackInvokedDispatcher")
    override fun onBackPressed() {
        if (Build.VERSION.SDK_INT < 33) handleBack() else super.onBackPressed()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        UrlPolicy.joinUrlFromDeepLink(intent.dataString)?.let { webView.loadUrl(it) }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        webView.saveState(outState)
    }

    override fun onDestroy() {
        if (ScreenShareState.listener != null) ScreenShareState.listener = null
        CallControl.endCallListener = null
        webView.destroy()
        super.onDestroy()
    }

    // ---- UI ----

    private fun buildUi() {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.parseColor("#0e1420")) }
        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#0e1420"))
        }
        root.addView(webView)

        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()

        splash = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0e1420"))
            setPadding(dp(32), dp(32), dp(32), dp(32))
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        val icon = ImageView(this).apply {
            setImageResource(R.drawable.ic_launcher_foreground)
            contentDescription = "شعار Legacy Talk"
            layoutParams = LinearLayout.LayoutParams(dp(112), dp(112))
        }
        val title = TextView(this).apply {
            text = "Legacy Talk"
            textSize = 30f
            setTextColor(Color.parseColor("#eef3ff"))
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(16) }
        }
        val tagline = TextView(this).apply {
            text = "سيرفراتك وقنواتك ومكالماتك في مكان واحد"
            textSize = 16f
            setTextColor(Color.parseColor("#9db0d0")) // 8.4:1 on #0e1420 (WCAG AA+)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(8) }
        }
        splashProgress = ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams(dp(40), dp(40)).apply { topMargin = dp(28) }
        }
        splashStatus = TextView(this).apply {
            text = "جارٍ الاتصال…"
            textSize = 15f
            setTextColor(Color.parseColor("#9db0d0"))
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dp(16) }
        }
        retryButton = Button(this).apply {
            text = "إعادة المحاولة"
            textSize = 16f
            minHeight = dp(52)
            minWidth = dp(180)
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, dp(52)
            ).apply { topMargin = dp(20) }
            setOnClickListener {
                splashProgress.visibility = View.VISIBLE
                retryButton.visibility = View.GONE
                splashStatus.text = "جارٍ الاتصال…"
                webView.reload()
            }
        }
        splash.addView(icon)
        splash.addView(title)
        splash.addView(tagline)
        splash.addView(splashProgress)
        splash.addView(splashStatus)
        splash.addView(retryButton)
        root.addView(splash)
        setContentView(root)
    }

    private fun hideSplash() {
        if (splash.visibility == View.VISIBLE) splash.visibility = View.GONE
    }

    private fun showLoadError() {
        if (pageLoaded) {
            Toast.makeText(this, "انقطع الاتصال بالإنترنت — تحقق من الشبكة وحاول مجدداً", Toast.LENGTH_LONG).show()
            return
        }
        splash.visibility = View.VISIBLE
        splashProgress.visibility = View.GONE
        splashStatus.text = "ما قدرنا نتصل بـ Legacy Talk.\nتحقق من الإنترنت ثم اضغط إعادة المحاولة."
        retryButton.visibility = View.VISIBLE
    }

    // ---- WebView ----

    private fun setupWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString LegacyTalkAndroid/1.0"
            if (Build.VERSION.SDK_INT >= 26) safeBrowsingEnabled = true
        }
        webView.addJavascriptInterface(LegacyBridge(), "LegacyAndroid")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?, request: WebResourceRequest?
            ): Boolean {
                val url = request?.url?.toString() ?: return true
                if (UrlPolicy.isAppUrl(url)) return false
                // Everything else leaves the app: external links in the
                // browser, tel:/mailto: in their apps. The JS bridge is
                // therefore only ever reachable from the Legacy Talk origin.
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    true
                } catch (_: ActivityNotFoundException) {
                    true
                } catch (_: Exception) {
                    true
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                if (UrlPolicy.isAppUrl(url)) {
                    pageLoaded = true
                    hideSplash()
                    view?.evaluateJavascript(SHIM_JS, null)
                    if (ScreenShareState.sharing) {
                        pushScreenState("sharing", "تشارك شاشتك الآن")
                    }
                }
            }

            override fun onReceivedError(
                view: WebView?, request: WebResourceRequest?, error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) showLoadError()
            }

            override fun onReceivedSslError(
                view: WebView?, handler: android.webkit.SslErrorHandler?,
                error: android.net.http.SslError?
            ) {
                handler?.cancel() // never proceed past a certificate error
                showLoadError()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                runOnUiThread { handleWebPermissionRequest(request) }
            }

            override fun onShowFileChooser(
                view: WebView?,
                callback: ValueCallback<Array<Uri>>?,
                params: FileChooserParams?
            ): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                return try {
                    @Suppress("DEPRECATION") startActivityForResult(buildFileChooserIntent(params), REQ_FILE)
                    true
                } catch (e: Exception) {
                    Log.w(TAG, "file chooser failed", e)
                    fileCallback = null
                    callback?.onReceiveValue(null)
                    false
                }
            }
        }

        webView.setDownloadListener { url, _, _, _, _ ->
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            } catch (_: Exception) {
                Toast.makeText(this, "ما قدرنا نفتح رابط التحميل", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun buildFileChooserIntent(params: WebChromeClient.FileChooserParams?): Intent {
        val accept = params?.acceptTypes?.filter { it.isNotBlank() } ?: emptyList()
        val wantsImage = accept.isEmpty() || accept.any { it.startsWith("image") || it == "*/*" }
        val mime = accept.firstOrNull { it.contains('/') } ?: "*/*"

        val getContent = Intent(Intent.ACTION_GET_CONTENT).apply {
            type = mime
            addCategory(Intent.CATEGORY_OPENABLE)
            if (params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            if (accept.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, accept.toTypedArray())
        }

        val extras = mutableListOf<Intent>()
        if (wantsImage) {
            try {
                val dir = File(cacheDir, "captures").apply { mkdirs() }
                val file = File(dir, "photo-${System.currentTimeMillis()}.jpg")
                val uri = Uri.parse("content://$packageName.fileprovider/captures/${file.name}")
                cameraCaptureUri = uri
                extras.add(Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                    putExtra(MediaStore.EXTRA_OUTPUT, uri)
                    addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                })
            } catch (e: Exception) {
                Log.w(TAG, "camera capture unavailable", e)
            }
        }
        return Intent.createChooser(getContent, "اختر ملفاً أو صورة").apply {
            if (extras.isNotEmpty()) putExtra(Intent.EXTRA_INITIAL_INTENTS, extras.toTypedArray())
        }
    }

    // ---- Web media permissions (mic/camera) ----

    private fun handleWebPermissionRequest(request: PermissionRequest) {
        val needed = mutableListOf<String>()
        for (resource in request.resources) {
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                    if (!granted(Manifest.permission.RECORD_AUDIO)) needed.add(Manifest.permission.RECORD_AUDIO)
                PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                    if (!granted(Manifest.permission.CAMERA)) needed.add(Manifest.permission.CAMERA)
            }
        }
        if (needed.isEmpty()) {
            grantWebPermissions(request, emptyMap())
            return
        }
        pendingPermissionRequest = request
        val prefs = getSharedPreferences("permissions", MODE_PRIVATE)
        val explainKey = "explained_" + needed.sorted().joinToString("_")
        if (!prefs.getBoolean(explainKey, false)) {
            prefs.edit().putBoolean(explainKey, true).apply()
            val what = when {
                needed.contains(Manifest.permission.RECORD_AUDIO) &&
                    needed.contains(Manifest.permission.CAMERA) -> "الميكروفون والكاميرا"
                needed.contains(Manifest.permission.CAMERA) -> "الكاميرا"
                else -> "الميكروفون"
            }
            AlertDialog.Builder(this)
                .setTitle("نحتاج إذن $what")
                .setMessage("حتى يسمعك ويشوفك أصدقاؤك في القناة الصوتية. ما نشغّل $what إلا وأنت داخل المكالمة.")
                .setPositiveButton("السماح") { _, _ ->
                    requestPermissions(needed.toTypedArray(), REQ_PERMISSIONS)
                }
                .setNegativeButton("ليس الآن") { _, _ ->
                    pendingPermissionRequest?.deny()
                    pendingPermissionRequest = null
                }
                .setOnCancelListener {
                    pendingPermissionRequest?.deny()
                    pendingPermissionRequest = null
                }
                .show()
        } else {
            requestPermissions(needed.toTypedArray(), REQ_PERMISSIONS)
        }
    }

    private fun grantWebPermissions(request: PermissionRequest, results: Map<String, Boolean>) {
        val grant = request.resources.filter { resource ->
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                    results[Manifest.permission.RECORD_AUDIO] ?: granted(Manifest.permission.RECORD_AUDIO)
                PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                    results[Manifest.permission.CAMERA] ?: granted(Manifest.permission.CAMERA)
                else -> false
            }
        }
        if (grant.isEmpty()) {
            request.deny()
            showPermissionDeniedHelp(request)
        } else {
            request.grant(grant.toTypedArray())
        }
    }

    private fun showPermissionDeniedHelp(request: PermissionRequest) {
        val permanentlyDenied = request.resources.any { resource ->
            val perm = when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
                else -> null
            }
            perm != null && !granted(perm) && !shouldShowRequestPermissionRationale(perm)
        }
        if (!permanentlyDenied) {
            Toast.makeText(this, "بدون الإذن ما تقدر تتكلم في القناة — اسمح وحاول مجدداً", Toast.LENGTH_LONG).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("الإذن مرفوض من الإعدادات")
            .setMessage("المكالمة تحتاج الميكروفون أو الكاميرا، والإذن مقفل حالياً. افتح إعدادات التطبيق واسمح به ثم ارجع للمكالمة.")
            .setPositiveButton("فتح الإعدادات") { _, _ ->
                try {
                    startActivity(
                        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                            .setData(Uri.parse("package:$packageName"))
                    )
                } catch (_: Exception) { /* settings unavailable */ }
            }
            .setNegativeButton("إغلاق", null)
            .show()
    }

    private fun granted(permission: String): Boolean =
        checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 && !granted(Manifest.permission.POST_NOTIFICATIONS)) {
            try {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_NOTIFICATION)
            } catch (_: Exception) { /* notification is best-effort */ }
        }
    }

    // ---- Screen-share state -> web ----

    private fun pushScreenState(state: String, message: String) {
        val js = "window.__legacyAndroidScreenState && window.__legacyAndroidScreenState(" +
            JSONObject.quote(state) + "," + JSONObject.quote(message) + ")"
        webView.evaluateJavascript(js, null)
        // No native Toast here: the web handler shows ONE message in the
        // voice alert (with retry). Toast+banner duplication confused users.
    }

    // ---- JS bridge (contract documented in Models.kt) ----

    inner class LegacyBridge {
        /**
         * Returns true when native accepted the share (consent dialog next),
         * false so the web can fall back to getDisplayMedia.
         */
        @JavascriptInterface
        fun startScreenShare(json: String): Boolean {
            val ctx = ScreenContext.parse(json) ?: run {
                Log.w(TAG, "invalid screen-share context")
                return false
            }
            runOnUiThread {
                if (ScreenShareState.sharing) {
                    pushScreenState("sharing", "تشارك شاشتك الآن — اضغط «شاشة» مرة ثانية للإيقاف")
                    return@runOnUiThread
                }
                ensureNotificationPermission()
                pendingScreenContext = ctx
                val manager = getSystemService(MediaProjectionManager::class.java)
                if (manager == null) {
                    pendingScreenContext = null
                    pushScreenState("error", "هذا الجهاز ما يدعم مشاركة الشاشة")
                    return@runOnUiThread
                }
                try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(manager.createScreenCaptureIntent(), REQ_PROJECTION)
                } catch (e: Exception) {
                    Log.e(TAG, "projection intent failed", e)
                    pendingScreenContext = null
                    pushScreenState("error", "النظام رفض طلب مشاركة الشاشة — حاول مجدداً")
                }
            }
            return true
        }

        @JavascriptInterface
        fun stopScreenShare() {
            runOnUiThread {
                startService(
                    Intent(this@MainActivity, ScreenShareService::class.java)
                        .setAction(ScreenShareService.ACTION_STOP)
                )
            }
        }

        @JavascriptInterface
        fun setCallActive(active: Boolean) {
            runOnUiThread {
                if (active) {
                    ensureNotificationPermission()
                    CallService.start(this@MainActivity)
                } else {
                    CallService.stop(this@MainActivity)
                }
            }
        }

        @JavascriptInterface
        fun isScreenSharing(): Boolean = ScreenShareState.sharing

        @JavascriptInterface
        fun appVersion(): String = "1.1"
    }

    /**
     * Interim shim until the web app calls the bridge itself: intercepts
         * the existing #vc-screen button, gathers context from the page, and
         * reports call activity so the foreground service can run. If the web
         * integrates the bridge directly, this shim stays harmless (it only
         * intercepts when the native bridge exists and a call is active).
         */
    private val SHIM_JS = """
            (function(){
              if (window.__legacyAndroidShim) return;
              window.__legacyAndroidShim = true;
              var lastCall = false;
              function toast(msg){
                var box = document.getElementById('toasts');
                if (!box) return;
                var d = document.createElement('div');
                d.className = 'toast'; d.textContent = msg;
                box.appendChild(d); setTimeout(function(){ d.remove(); }, 4200);
              }
              window.__legacyAndroidScreenState = function(state, message){
                var btn = document.getElementById('vc-share');
                var label = btn && btn.querySelector('.vc-label');
                if (label) label.textContent = (state === 'sharing' || state === 'starting') ? 'إيقاف' : 'شاشة';
                if (message) toast(message);
              };
              document.addEventListener('click', function(ev){
                var btn = ev.target.closest && ev.target.closest('#vc-share');
                if (!btn || !window.LegacyAndroid) return;
                var lt = window.__lt;
                if (!lt || !lt.inVoice || !lt.cur) return; // let the web explain
                ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation();
                if (window.LegacyAndroid.isScreenSharing()) {
                  window.LegacyAndroid.stopScreenShare();
                  return;
                }
                var me = {};
                try { me = JSON.parse(localStorage.getItem('lt_me') || '{}'); } catch(e) {}
                var ok = window.LegacyAndroid.startScreenShare(JSON.stringify({
                  serverCode: lt.cur.code,
                  channelId: lt.inVoice,
                  memberId: me.id || '',
                  name: me.name || '',
                  workerUrl: 'https://legacy-talk-rtc.aliyaser2000aa.workers.dev',
                  sfuToken: lt.sfuToken || null
                }));
                if (!ok) toast('تعذّر بدء مشاركة الشاشة من التطبيق');
              }, true);
              setInterval(function(){
                var inCall = !!(window.__lt && window.__lt.inVoice);
                if (inCall !== lastCall) {
                  lastCall = inCall;
                  if (window.LegacyAndroid) window.LegacyAndroid.setCallActive(inCall);
                }
              }, 1500);
            })();
        """.trimIndent()
    }
