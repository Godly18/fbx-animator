# FBX Animator

An Android app whose only job is animation. You open a zip of FBX objects, Claude rigs the unrigged characters and animates everything through transforms (position, rotation, scale, local or world axes), then you export one file that Claude uses to texture, light and render the final mp4.

```
Claude  --MCP (HTTPS)-->  relay (Node)  --WebSocket-->  Android app (WebView + three.js)
```

**Status: first build, not yet run on a device.** The JavaScript and relay pass syntax checks and the keyframe maths is tested, but nobody has compiled the Android project or loaded a real FBX through it. Expect a round or two of fixes.

## Folders

- `relay/` – small Node server. Claude talks to it as a custom MCP connector; the phone connects to it by WebSocket.
- `android/` – Android Studio project. The app is a thin Kotlin shell around a WebView; all the 3D and animation logic is in `android/app/src/main/assets/www/app.js`.

## 1. Run the relay

Needs Node 18+. Claude can only reach it over public HTTPS, so host it somewhere (Railway, Render, Fly.io, a VPS) or expose your PC with a tunnel (for example Cloudflare Tunnel).

```
cd relay
npm install
TOKEN=<a long random string> npm start
```

Use the same TOKEN everywhere below. It is the only thing protecting the relay, so make it long (32+ characters) and keep it private.

Health check: `GET https://<your relay host>/health` returns JSON with uptime, whether the phone is connected and responsive, and the phone's ping time (it waits at most 2 seconds for the phone). It needs no token and reveals nothing about your scene, so it is safe to point a hosting provider's health monitor at it.

## 2. Build the app

1. `cd android && ./setup-three.sh` (once; copies three.js 0.170.0 into the app's assets. On Windows use Git Bash or WSL.)
2. Open the `android` folder in Android Studio, let Gradle sync (accept any suggested plugin upgrade), plug in your phone and press Run.
3. In the app open **Link**, enter `wss://<your relay host>` and the token, tap **Connect**. The dot at the top turns green.

For testing on your home network you can use `ws://<PC address>:8080`.

## Build the APK with GitHub Actions (no local build needed)

The workflow in `.github/workflows/build-android.yml` downloads three.js 0.170.0 (`android/setup-three.sh`), then builds a debug APK and a release APK with the Gradle wrapper (Gradle 8.7, Android Gradle Plugin 8.5.2, Java 17). It runs on every push to `main`, whenever a GitHub Release is published, and on demand.

**Trigger a build manually**

1. Open your repository on GitHub → **Actions** tab.
2. Choose **Build Android APK** in the left list.
3. Click **Run workflow**, pick the `main` branch, click the green **Run workflow** button.

**Download the APKs**

1. Actions → click the finished run (green tick).
2. Scroll to **Artifacts** at the bottom of the run page.
3. Download `fbx-animator-debug-apk` (contains `app-debug.apk`) and unzip it. Copy the APK to your phone and install it (allow "install unknown apps"). This is the one to use for testing.
4. Download `fbx-animator-release-apk` for the release build. Without signing set up (see below) it contains `app-release-unsigned.apk`, which Android will not install. With signing set up it contains the installable `app-release.apk`. Use the debug APK for testing.

Artifacts are kept for 30 days.

**Sign the release APK (optional)**

1. Create a keystore once on your PC and keep it and its password safe, outside the repo:
   `keytool -genkeypair -v -keystore fbx-release.jks -alias fbx -keyalg RSA -keysize 2048 -validity 10000`
2. Convert it to text (Git Bash: `base64 -w0 fbx-release.jks`).
3. Repository → Settings → Secrets and variables → Actions → add these secrets: `ANDROID_KEYSTORE_BASE64` (the text from step 2), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (for example `fbx`), `ANDROID_KEY_PASSWORD`.

From the next build the release APK is signed automatically. If `ANDROID_KEYSTORE_BASE64` is not set, the release APK stays unsigned. Never commit the `.jks` file; if you lose it you cannot update an installed app.

**Publish a GitHub Release with the APK attached**

1. Repository → **Releases** → **Draft a new release**.
2. Create a tag (for example `v1.0.0`), add a title, click **Publish release**.
3. The workflow starts automatically. If both builds succeed, the release APK is attached to that Release as `fbx-animator-<tag>-release.apk` (or `-release-unsigned.apk` if signing isn't set up). If the build fails, nothing is attached.

The version code is not changed automatically. Edit `versionCode` / `versionName` in `android/app/build.gradle.kts` yourself before a release.

## Fewer approval prompts, and running in the background

**Approvals.** The "approve this tool call" prompts come from the Claude app, not from this app or the relay, so nothing here can switch them off. Two things reduce them:

- The relay has a `batch` tool that runs many commands (for example `set_clip` plus 100 `set_keyframe`) in one call, so a whole walk cycle needs one approval. Tell Claude: "Use the batch tool for all keyframes." `get_screenshot` is the only tool that cannot go inside a batch.
- In the Claude app's connector settings for this connector, set its tools to always allow if your app version offers that (the wording and location vary by app and plan).

**Background running.** When you tap **Connect** in the Link tab, the app starts a foreground service (a "FBX Animator is linked to Claude" notification) with a wake lock and Wi-Fi lock, so the link keeps working with the screen off or the app in the background. Back sends the app to the background while linked. Android 13+ asks to show notifications, and the app asks once to be exempt from battery optimisation; accept both for the most reliable result. The service stops when you tap **Disconnect** or swipe the app away from recent apps. Some phone makers (Xiaomi, Huawei, Samsung "sleeping apps") kill background apps anyway; if so, also set the app to "Unrestricted" in the phone's battery settings. This has not been tested on a device yet.

## 3. Connect Claude

In Claude on the web: Settings → Connectors → Add custom connector, and use `https://<your relay host>/mcp/<TOKEN>`. Once added, the connector should also be available in the mobile app (custom connectors depend on your plan). Turn it on for the chat.

## Workflow

1. In the app tap **Open zip**. The app only reads the zip's file list at first, then the **Library** tab shows every FBX grouped by folder (characters, props, bank lobby, vault, street, vehicles, composed scenes, animations). Tap **Add** on what you need, or **Add all** for a folder. Nothing heavy is loaded until you add it, so a 120-file, 38 MB pack is fine on a phone.
2. For an unrigged T-pose character tap **Rig** in the Library row (or select it and use **Auto-rig** in the Scene tab). The app measures the body mesh, builds the pack's 25-bone skeleton (Hips, Spine, Spine1, Spine2, Neck, Head, Jaw, eyes, shoulders, arms, hands, legs, feet, toes), skins every mesh (hair, mask, glasses and so on) and keeps the face blendshapes.
3. Put the pack's own clips on it: Library → animations → **Clips** on `HumanoidRig_AllClips`, select a rigged character, tap a clip (idle, walk, run, sit, faint, ...). They retarget by bone name and scale to the character's height.
4. Or tell Claude what to do:

   > Use the fbx-animator tools. Call list_library, then add Dennis, Vinnie and the bank_lobby shell, teller_counter and marble_floor. auto_rig both characters and check with a screenshot. Apply the walk clip to Dennis and idle to Vinnie, then make Vinnie turn to look at Dennis at 1.5 s. Add a frown and brow-angry on Vinnie_Body from 1 s to 2 s.

5. Tap **Export** and save `scene_export.zip`.
6. Start a chat with Claude, upload `scene_export.zip` and any audio, and describe the shot (camera, lighting, effects, length, music). Claude renders the mp4.

Notes for this pack: characters are placed 2.6 m apart along X when added; composed scenes are ready-made copies of the other assets (adding both a scene and its parts doubles them); the preview images and README in the zip are ignored.

## Rig naming

Every bone is named `<CharacterId>__<StandardBone>`, for example `Dennis__LeftForeArm`. Auto-rig uses the Cash & Carry names: Hips (root), Spine, Spine1, Spine2, Neck, Head, Jaw, LeftEye, RightEye, Left/Right Shoulder, Arm, ForeArm, Hand, UpLeg, Leg, Foot, ToeBase. For other characters Claude can use any standard names through `create_armature`. The armature group is `<CharacterId>__Armature`.

Conventions everywhere: +Y is up, characters face +Z, a character's left is +X, rotations are Euler XYZ in degrees (quaternions inside the GLB).

Skinning is automatic: each vertex is weighted to the nearest bone segments (up to four). On the ten Cash & Carry characters the rig maths placed the skeleton correctly and the arms, legs, head and torso went to the right bones in tests on the actual meshes (run offline, not yet seen on a phone). Loose clothing, long hair, capes or tails would do worse. If a joint is off, Claude can adjust `suggest_rig`'s output and call `create_armature`.

## Export format (`scene_export.zip`)

- `scene.glb` – all meshes, textures embedded by the FBX, armatures with skin weights, and every clip as a glTF animation. Node names are unique across the scene. The base pose is the rest (T) pose.
- `scene.json` – objects with bounding boxes, `characters` (armature name and each bone with its standard name and parent), and `clips` (name, duration, fps, loop, animated nodes), plus the axis conventions.

## Claude tools

`list_library`, `add_assets`, `remove_asset`, `get_hierarchy`, `get_mesh_info`, `suggest_rig`, `auto_rig`, `create_armature`, `list_animations`, `apply_clip`, `set_transform`, `set_keyframe`, `set_morph`, `clear_keyframes`, `set_clip`, `list_clips`, `seek`, `play`, `stop`, `reset_pose`, `get_screenshot`.

## Known limits

- Interpolation is linear (slerp for rotation). Easing comes from adding more keys.
- No IK. A foot that should stay planted needs keys on the leg bones; Claude can work out the angles from bone lengths.
- Large exports pass through Android's JavaScript bridge as base64. Zips beyond roughly 50 MB may fail; split big scenes.
- Tapping a mesh selects it, but bones are selected from the Scene tab.
- Clips embedded in prop and vehicle FBX files (siren_flash, dummy_blink, dummy_talk and so on) are imported when you add the asset. Rig-only animation files are used through `apply_clip`.
- The pack's README says its FBX files were written by a custom exporter and have not been opened in Blender or Unity. They parse fine in my tests, but if one fails to load in the app, tell me the file name.
- Phone memory: a whole city street plus a dozen characters may be too heavy. Add what the shot needs.
