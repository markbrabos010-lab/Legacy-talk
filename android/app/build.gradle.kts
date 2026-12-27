plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.legacytalk.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.legacytalk.app"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "1.1"
        // Ali's tablet and virtually all current phones/tablets are ARM.
        // Excluding x86 keeps the WebRTC native libraries from doubling the APK.
        ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // No release keystore exists yet; the deliverable APK is signed
            // with the debug key and declared as such. See README.md.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}")
    }
}

dependencies {
    // No AndroidX on purpose: platform APIs cover everything this shell
    // needs, which keeps the APK small and the manual build simple.
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // Maintained WebRTC Android builds (org.webrtc API). The old
    // org.webrtc:google-webrtc artifact is no longer published to Maven Central.
    implementation("io.github.webrtc-sdk:android:137.7151.05")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
