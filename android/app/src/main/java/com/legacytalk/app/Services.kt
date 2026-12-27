package com.legacytalk.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/**
 * Foreground services keep the call / screen share alive when the user
 * switches to another app (e.g. the game they are sharing).
 * Notification copy follows ux-copy: say what is happening and give the
 * exact action verb on the button ("إيقاف المشاركة", "إنهاء المكالمة").
 */
object Notify {
    const val CHANNEL_CALL = "legacy_call"
    const val CHANNEL_SCREEN = "legacy_screen"
    const val ID_CALL = 1001
    const val ID_SCREEN = 1002

    fun ensureChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_CALL, "المكالمات", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "تظهر أثناء وجودك في قناة صوتية" }
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_SCREEN, "مشاركة الشاشة", NotificationManager.IMPORTANCE_LOW)
                .apply { description = "تظهر أثناء مشاركة شاشتك مع القناة" }
        )
    }

    fun openAppIntent(context: Context): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        return PendingIntent.getActivity(
            context, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    fun serviceAction(context: Context, service: Class<*>, action: String, requestCode: Int): PendingIntent {
        val intent = Intent(context, service).setAction(action)
        return PendingIntent.getService(
            context, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }
}

/** Shared state so MainActivity can push screen-share state into the web UI. */
object ScreenShareState {
    @Volatile var sharing: Boolean = false
    @Volatile var listener: ((state: String, message: String) -> Unit)? = null

    fun emit(state: String, message: String) {
        sharing = state == "sharing" || state == "starting"
        listener?.invoke(state, message)
    }
}

/** Lets the call notification ask the web UI to leave the voice channel. */
object CallControl {
    @Volatile var endCallListener: (() -> Unit)? = null
}

class CallService : Service() {
    companion object {
        const val ACTION_END = "com.legacytalk.app.END_CALL"
        private const val TAG = "LegacyCallService"

        fun start(context: Context) {
            try {
                context.startForegroundService(Intent(context, CallService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "start failed", e)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, CallService::class.java))
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_END) {
            val listener = CallControl.endCallListener
            if (listener != null) listener() else stopSelf()
            return START_NOT_STICKY
        }
        Notify.ensureChannels(this)
        val notification = Notification.Builder(this, Notify.CHANNEL_CALL)
            .setSmallIcon(R.drawable.ic_stat_bubble)
            .setContentTitle("مكالمة Legacy Talk جارية")
            .setContentText("أنت في قناة صوتية — اضغط للرجوع للمكالمة")
            .setContentIntent(Notify.openAppIntent(this))
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_CALL)
            .addAction(0, "إنهاء المكالمة",
                Notify.serviceAction(this, CallService::class.java, ACTION_END, 1))
            .build()

        // Only claim the microphone/camera types we actually hold permission
        // for; Android 14+ rejects a foreground service whose type permission
        // is missing. mediaPlayback covers listen-only guests.
        var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
            == PackageManager.PERMISSION_GRANTED
        ) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        if (checkSelfPermission(android.Manifest.permission.CAMERA)
            == PackageManager.PERMISSION_GRANTED
        ) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(Notify.ID_CALL, notification, type)
            else startForeground(Notify.ID_CALL, notification)
        } catch (e: Exception) {
            Log.w(TAG, "startForeground failed", e)
            stopSelf()
        }
        return START_STICKY
    }
}

class ScreenShareService : Service() {
    companion object {
        const val ACTION_STOP = "com.legacytalk.app.STOP_SCREEN"
        const val EXTRA_CONTEXT = "context"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_DATA = "data"
        private const val TAG = "LegacyScreenService"
    }

    private var publisher: ScreenSharePublisher? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            publisher?.stop("user")
            if (publisher == null) {
                ScreenShareState.emit("stopped", "أوقفت مشاركة الشاشة")
                stopSelf()
            }
            return START_NOT_STICKY
        }
        if (publisher != null) return START_STICKY // already sharing

        val ctx = intent?.getStringExtra(EXTRA_CONTEXT)?.let { ScreenContext.parse(it) }
        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, 0) ?: 0
        @Suppress("DEPRECATION")
        val data: Intent? = intent?.getParcelableExtra(EXTRA_DATA)
        if (ctx == null || data == null) {
            ScreenShareState.emit("error", "ما وصلتنا بيانات المشاركة — ادخل القناة الصوتية وشارك من جديد")
            stopSelf()
            return START_NOT_STICKY
        }

        Notify.ensureChannels(this)
        // The mediaProjection foreground service must be running BEFORE the
        // virtual display is created (required since Android 10/14).
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(
                    Notify.ID_SCREEN,
                    buildNotification("جارٍ بدء مشاركة الشاشة…"),
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                )
            } else {
                startForeground(Notify.ID_SCREEN, buildNotification("جارٍ بدء مشاركة الشاشة…"))
            }
        } catch (e: Exception) {
            Log.e(TAG, "startForeground failed", e)
            ScreenShareState.emit("error", "النظام رفض بدء مشاركة الشاشة — أعد فتح التطبيق وحاول مجدداً")
            stopSelf()
            return START_NOT_STICKY
        }

        val metrics = resources.displayMetrics
        val (w, h) = CaptureSize.scale(metrics.widthPixels, metrics.heightPixels)
        publisher = ScreenSharePublisher(
            applicationContext, ctx, resultCode, data, w, h
        ) { state, message ->
            ScreenShareState.emit(state, message)
            when (state) {
                "sharing" -> updateNotification("الآخرون في القناة الصوتية يشوفون شاشتك الآن")
                "stopped", "error", "denied" -> {
                    publisher = null
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        publisher?.start()
        return START_STICKY
    }

    override fun onDestroy() {
        publisher?.stop("user")
        publisher = null
        super.onDestroy()
    }

    private fun buildNotification(text: String): Notification =
        Notification.Builder(this, Notify.CHANNEL_SCREEN)
            .setSmallIcon(R.drawable.ic_stat_bubble)
            .setContentTitle("مشاركة الشاشة شغالة")
            .setContentText(text)
            .setContentIntent(Notify.openAppIntent(this))
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .addAction(0, "إيقاف المشاركة",
                Notify.serviceAction(this, ScreenShareService::class.java, ACTION_STOP, 2))
            .build()

    private fun updateNotification(text: String) {
        val nm = getSystemService(NotificationManager::class.java) ?: return
        try {
            nm.notify(Notify.ID_SCREEN, buildNotification(text))
        } catch (e: Exception) {
            Log.w(TAG, "notify failed", e)
        }
    }
}
