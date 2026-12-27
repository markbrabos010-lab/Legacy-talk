package com.legacytalk.app

import android.app.Application
import android.webkit.WebView

class LegacyTalkApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // Lets chrome://inspect debug the WebView in debug builds only.
        if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true)
    }
}
