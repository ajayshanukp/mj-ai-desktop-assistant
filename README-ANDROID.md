# MJ Android Deployment Guide

This project has been configured for Android deployment using Capacitor. 

## Requirements

- Node.js
- Android Studio
- Java Development Kit (JDK) 17+

## Build Instructions

1. **Install Dependencies**
   ```bash
   npm install
   ```

2. **Configure Environment Variables**
   For the backend to work, configure `.env` based on `.env.example`.
   For the frontend to connect to the backend on a physical device, set `VITE_API_BASE_URL` in a `.env.local` or `.env.production` file.
   *Example for local network testing:*
   ```env
   VITE_API_BASE_URL=http://192.168.1.100:3000
   ```
   *If you do not set this, the app defaults to `http://10.0.2.2:3000` which connects to the host machine from an Android Emulator.*

3. **Build the Web Frontend**
   ```bash
   npm run build
   ```

4. **Sync with Capacitor**
   ```bash
   npx cap sync android
   ```

5. **Open in Android Studio**
   ```bash
   npx cap open android
   ```

6. **Create a Debug APK or Release AAB**
   - Inside Android Studio, go to **Build** > **Build Bundle(s) / APK(s)** > **Build APK(s)** for a debug version.
   - For a production release, go to **Build** > **Generate Signed Bundle / APK...** and follow the prompts to create an Android App Bundle (.aab).

7. **Install on Phone**
   - For Debug APKs, copy the `.apk` file to your phone and open it, or run the app directly to your connected phone via Android Studio by pressing the **Play (Run)** button.

## Required Permissions to Approve

When you first open the app and start voice mode, Android will ask you to approve:
- **Microphone Access (`RECORD_AUDIO`)**: Required to hear your voice and communicate with MJ.

## Known Limitations & Background Execution

- **Background / Screen-Off Voice**: Android strictly manages background tasks to save battery. When you turn off the screen or minimize the app, the Android OS suspends the Capacitor WebView, which immediately pauses JavaScript execution and stops the microphone capture. 
- **Native Solution Required**: To support continuous voice interaction with the screen off, a Native Android Foreground Service (with a persistent notification and native `AudioRecord` implementation) must be developed as a custom Capacitor Plugin. Due to the complexity and Android OS restrictions, this cannot be purely faked in JavaScript. The current implementation uses JavaScript `navigator.mediaDevices`, meaning the app must remain open and the screen on to continue voice interactions.
