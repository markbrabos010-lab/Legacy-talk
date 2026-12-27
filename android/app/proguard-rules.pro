# WebRTC uses JNI + reflection; keep its API surface.
-keep class org.webrtc.** { *; }
-keepattributes Signature
# JS bridge methods are called from the WebView by name.
-keepclassmembers class com.legacytalk.app.MainActivity$LegacyBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-dontwarn okhttp3.**
-dontwarn okio.**
