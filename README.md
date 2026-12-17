# FBX Animator

An Android app whose only job is animation. You open a zip of FBX objects, Claude rigs the unrigged characters and animates everything through transforms (position, rotation, scale, local or world axes), then Claude directs a camera. The app is also the render engine: GitHub Actions runs the same three.js engine headless, draws only what the camera sees, and encodes the final mp4. No Blender.

```
Claude  --MCP (HTTPS)-->  relay (Node)  --WebSocket-->  Android / Windows app (three.js engine)
                                                             |  render package (scene.glb + camera + settings)
                                                             v
                                       GitHub Actions: the same engine in headless Chromium -> ffmpeg -> mp4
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

The workflow in `.github/workflows/build-android.yml` downloads three.js 0.170.0 (`android/setup-three.sh`), then builds a debug APK and a release APK (and, in a second job, the Windows app) with the Gradle wrapper (Gradle 8.7, Android Gradle Plugin 8.5.2, Java 17). It runs on every push to `main`, whenever a GitHub Release is published, and on demand.

**Trigger a build manually**

1. Open your repository on GitHub → **Actions** tab.
2. Choose **Build Android APK** in the left list.
3. Click **Run workflow**, pick the `main` branch, click the green **Run workflow** button.

**Download the builds**

Builds are published as GitHub Release assets, not Actions artifacts, so they do not use your Actions storage.

1. Open your repository on GitHub → **Releases** (right-hand side of the code page).
2. Every push to `main` or manual run replaces the pre-release **Latest build** (tag `latest-build`). When you publish a Release yourself, the build attaches the files to that Release instead.
3. Under **Assets** download `fbx-animator-<tag>-debug.apk` and copy it to your phone (allow "install unknown apps"). This is the one to use for testing.
4. `fbx-animator-<tag>-release.apk` is the release build. Without signing set up (see below) the file is named `...-release-unsigned.apk`, which Android will not install. Use the debug APK for testing.
5. The Windows installer and portable exe are in the same Assets list.

Render jobs (video) hand their pieces between jobs as temporary release assets that are deleted when the render ends; the finished video is attached to the draft release the app created.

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

## Saved projects: folders, autosave and Open folder

When you open a zip, the app opens your phone's file manager and asks you to choose (or create) the folder to unpack it into. It unpacks the zip's files there and makes an `animations` folder inside. That folder is the project. As you work (by hand or through Claude) the app saves your animations automatically, one file per object or character:

- one animated object: `animations/<Object>.anim.json`
- two or more animated objects: they go in a sub-folder named for the whole scene, for example `animations/Bank_Heist_Lobby/Dennis.anim.json` and `animations/Bank_Heist_Lobby/BigTeddy.anim.json`

**Scene folder names come from Claude, not from the objects.** As soon as a second object has animation, the app adds an `action_required` note to the results it sends back to Claude, asking it to call the `name_scene` tool with one short name for the scene. The app then creates `animations/<name>/`, moves every object's file into it and removes the old copies. Until Claude has named the scene (or if you work without Claude) the files stay safely in `animations/`; you can also type a name yourself in the **Name scene** box that appears at the top of the Library tab. Calling `name_scene` again renames the folder.

Each file keeps the clips, the keyframes and the rig, so nothing is lost. To continue later, tap **Open folder** (next to Open zip) and choose the project folder; the app lists its assets, loads the saved characters, rebuilds their rigs and restores the animations. Opening the same zip and choosing the same folder again also restores them. Use **Export** as before to make the glTF zip for other tools.

First use: Android asks you to turn on **All files access** for the app (a settings screen opens once). Without it the app still works but cannot save to your folders. If your zip already contains a folder called `animations` with FBX clips, the saved `.json` files sit next to them. If you cancel the folder picker the zip stays open for this session, but nothing is saved automatically.

## Windows app

The same web app also builds as a Windows program (`desktop/`, Electron). The workflow produces `FBX-Animator-Setup-<version>.exe` (installer) and `FBX-Animator-Portable-<version>.exe`, which you download from the repository's **Releases** page (Assets). Windows SmartScreen may warn because the exe is not code-signed: choose More info → Run anyway. On Windows, opening a zip shows the normal folder dialog (with Make New Folder), and Open folder, autosave, Export and the Link tab work the same way. To try it from source: `bash android/setup-three.sh`, then `cd desktop && npm install && npm start`. It has not been run on Windows yet.

## Fewer approval prompts, and running in the background

**Approvals.** The "approve this tool call" prompts come from the Claude app, not from this app or the relay, so nothing here can switch them off. Two things reduce them:

- The relay has a `batch` tool that runs many commands (for example `set_clip` plus 100 `set_keyframe`) in one call, so a whole walk cycle needs one approval. Tell Claude: "Use the batch tool for all keyframes." `get_screenshot` is the only tool that cannot go inside a batch.
- In the Claude app's connector settings for this connector, set its tools to always allow if your app version offers that (the wording and location vary by app and plan).

**Background running.** When you tap **Connect** in the Link tab, the app starts a foreground service (a "FBX Animator is linked to Claude" notification) with a wake lock and Wi-Fi lock, so the link keeps working with the screen off or the app in the background. Back sends the app to the background while linked. Android 13+ asks to show notifications, and the app asks once to be exempt from battery optimisation; accept both for the most reliable result. The service stops when you tap **Disconnect** or swipe the app away from recent apps. Some phone makers (Xiaomi, Huawei, Samsung "sleeping apps") kill background apps anyway; if so, also set the app to "Unrestricted" in the phone's battery settings. This has not been tested on a device yet.

## 3. Connect Claude

In Claude on the web: Settings → Connectors → Add custom connector, and use `https://<your relay host>/mcp/<TOKEN>`. Once added, the connector should also be available in the mobile app (custom connectors depend on your plan). Turn it on for the chat.

## Workflow

1. In the app tap **Open zip**, then pick the folder to unpack it into. The app only reads the zip's file list at first, then the **Library** tab shows every FBX grouped by folder (characters, props, bank lobby, vault, street, vehicles, composed scenes, animations). Tap **Add** on what you need, or **Add all** for a folder. Nothing heavy is loaded until you add it, so a 120-file, 38 MB pack is fine on a phone.
2. For an unrigged T-pose character tap **Rig** in the Library row (or select it and use **Auto-rig** in the Scene tab). The app measures the body mesh, builds the pack's 25-bone skeleton (Hips, Spine, Spine1, Spine2, Neck, Head, Jaw, eyes, shoulders, arms, hands, legs, feet, toes), skins every mesh (hair, mask, glasses and so on) and keeps the face blendshapes.
3. Put the pack's own clips on it: Library → animations → **Clips** on `HumanoidRig_AllClips`, select a rigged character, tap a clip (idle, walk, run, sit, faint, ...). They retarget by bone name and scale to the character's height.
4. Or tell Claude what to do:

   > Use the fbx-animator tools. Call list_library, then add Dennis, Vinnie and the bank_lobby shell, teller_counter and marble_floor. auto_rig both characters and check with a screenshot. Apply the walk clip to Dennis and idle to Vinnie, then make Vinnie turn to look at Dennis at 1.5 s. Add a frown and brow-angry on Vinnie_Body from 1 s to 2 s.

5. Tell Claude about the shot. It sets the camera with `camera_set_keys` / `camera_orbit`, checks the framing with `get_screenshot` (view `camera`, at any time), then calls `render_video`. See **Long videos** below.
6. (Optional) **Export** still makes `scene_export.zip` (glTF scene + animation sidecar) for use in other tools.

Notes for this pack: characters are placed 2.6 m apart along X when added; composed scenes are ready-made copies of the other assets (adding both a scene and its parts doubles them); the preview images and README in the zip are ignored.

## Long videos: scenes, physics, rendering (up to ~10 minutes, 720p)

**Scenes.** A project is a list of scenes, one per scene of your script. For each scene Claude calls `begin_scene`, adds the objects, animates them, sets the camera (and audio) and the app saves it in `animations/<Scene>/` (`scene.json` plus one `<Object>.anim.json` per object; `animations/project.json` holds the order). Reopening the folder restores everything. `open_scene`, `list_scenes`, `reorder_scenes` and `delete_scene` manage them; the **Scenes** tab shows them. Older single-scene projects still open.

**Objects coming and going.** `set_visibility` (key at a time) and `show_between` (visible from start to end) make an object appear or vanish. Hidden objects are not drawn and have no collider. Because the renderer builds each scene from the app's own recipe and draws exactly the frames it needs, there is no "is it in view" check any more (that check, which could miss objects, was removed on purpose).

**Audio.** Open an audio zip (Scenes tab), then `list_audio` / `set_audio` / `clear_audio` / `get_scene_audio` put sound cues on a scene's timeline (start, volume, fades, trim, loop). The final video mixes them. Audio is not played back inside the app.

**Chaining clips.** `apply_clip` with `start` places a library clip at that time inside an existing scene clip (`as`), so several clips can follow one another: `apply_clip(..., as:"main", start:2)`, then the next with `start` = the returned `end` + 0.2. Only the bones the clip animates are touched; hold keys before and after keep the pose, `blend` (default 0.2 s) smooths the join, `speed` scales the clip, `mode:"replace"` swaps the bones' tracks, and `carry_position:true` continues the hips from where they are. Without these options `apply_clip` behaves as before.

**Parenting.** `set_parent {node:"Gun", parent:"Vinnie__RightHand"}` attaches any node to any other node or bone. `follow: "local"` (default) makes the child move, turn and scale with the parent; `follow: "world"` links it but keeps its own world position while the parent moves; `inherit: ["position"]` etc. mixes the two. `keep_world` (default true) means nothing jumps when the link starts. `start`/`end` (clip seconds) make the link timed: pick a gun up at 2 s and put it down at 6 s, and it keeps its world pose after `end`. While linked, the child's own keys are relative to the parent. Links are solved after the animation is sampled, in the app and in the render, and are saved in `scene.json` (`links`).

**Lip sync and subtitles.** Characters with the 15 viseme blendshapes (`viseme_sil`, `_PP`, `_FF`, `_TH`, `_DD`, `_kk`, `_CH`, `_SS`, `_nn`, `_RR`, `_aa`, `_E`, `_ih`, `_oh`, `_ou`; the older `_I _O _U _FV _MBP` names also work) can speak: `lip_sync` turns the line's text into mouth keys on every mesh of the character that has visemes (head, goatee, mask ...). Given the voice file (`audio`) it reads the audio's loudness, starts and ends the line where the voice really is, skips pauses and opens wider on loud parts; without audio give `start`/`end`. `add_dialogue` does one script line in a single call: audio cue + lip sync + subtitle. `add_subtitles` adds a package of cues `{speaker, text, start, end}` for a scene (scene seconds, same clock as `set_audio`), `set_subtitle_style` sets font size, colours, position and speaker colours for the whole project. Subtitles are burned into the frames at render time (in each render chunk, so they stay in sync with the audio) and appear in the camera-view screenshot and preview. They are saved in `scene.json` (`subtitles`).

**Acting (high-level actions).** Instead of keyframes, Claude can send one action per call and the app does the rest:

```
act {character:"Vinnie", action:"walk", start_time:2, duration:3, target_position:[3,5], emotion:"happy", dialogue:"Hello everyone!", camera:"medium_shot"}
```

The app keeps an action timeline **per character** (saved next to the character's animation as `<Character>.perf.json`, together with what it measured about the character: height, rig, the travel speed of each clip). It chains the actions in time (no `start_time` = right after the previous action; a gap is filled with idle; a `start_time` before the previous action's end interrupts it), fits the clip speed to the distance so the feet match, turns the character to face where it walks, eases the movement (speed up, cruise, slow down), sets the face (`emotion`: happy, sad, angry, surprised, scared, disgusted, worried, smug, confused, laugh, neutral, or `weights` for morphs by name), adds the spoken line (`dialogue`: audio cue + lip sync + subtitle, as `add_dialogue`) and places the camera shot (`camera`: close_up, medium_shot, full_shot, wide, low_angle, high_angle, over_shoulder, two_shot, follow). Axes are the app's own: **X right, Y forward, Z up**; `target_position` is `[x, y]` (stay on the ground) or `[x, y, z]`; `facing` is degrees (0 faces +Y, +90 turns left).

- `act` only plans and returns the computed start, end and positions. The keys, faces, dialogue, cameras and the collision check are written when Claude calls `get_performance` (or `solve_performance`, which rewrites everything), before a screenshot/preview, a render, or on autosave. Send all `act` calls in one `batch`, then call `get_performance` once.
- Fix or change one action with `edit_action {id, ...}` (later actions re-chain; `null` clears a field) and `remove_action`.
- **Actions come from the clip library** (`list_actions`; `apply_clip` still only applies library clips), **or Claude makes new ones from keyframes** with `define_action {character, name, tracks}` (bone rotations/positions over time, blended in and out like a clip) and uses them with `act`.
- Once a character has actions, its body animation belongs to them: use `edit_action`/`remove_action`, not `set_keyframe` (those keys are replaced the next time the performance is applied).

**Collisions are automatic.** Everything with a collider (scenery, props, characters) takes part. When a walking character is held back by a collider the app stops it on the spot: the walk ends where it was stopped, it stands there (idle) until the action's original end, and its next actions chain from that spot. Things set `movable: true` in `set_physics` get the force of the character that hits them (heavier things resist more); immovable ones (`movable: false`, the default for scenery) stop the mover. Colliders follow what they are on: a character's collider is body pieces that follow its current pose; an object held or attached to something (`set_parent`) becomes part of its carrier's collider, so a gun in a hand moves with the hand and stops the carrier if it hits a wall. The check runs the whole scene up to five times, until no new stop is found, and `get_performance` reports who was stopped, by what, and what was pushed. Turn it off per call with `collisions:false`.

**Physics: on the server or on this phone.** Simulating collisions is heavy for a phone. In the Animate tab (Physics) two buttons choose where it runs; the button you tap also becomes the choice used for physics that Claude starts (`simulate_physics`, `act`'s collision check; `simulate_physics` also takes `where: "server" | "phone"`).
- *Run on server*: the phone packs the job (shapes, poses, targets; gzip, a few MB), uploads it to the bucket with a presigned link from the relay (`POST /api/jobs/physics-urls`), and starts the GitHub workflow `.github/workflows/physics-sim.yml` ("Physics simulate"). The runner executes the same `simulate()` with Rapier in Node (`physics-runner/run.mjs`) and uploads the result; the phone polls for it, downloads it and writes the keys exactly as a local run does. Needs: the relay online with R2 configured (same as video rendering), the GitHub repository and token from the Scenes tab (Actions: read and write), and `physics-sim.yml` and `physics-runner/` on the repository's default branch. The relay must be redeployed for the new endpoint.
- *Run on this phone*: the same simulation in small time slices, so the screen stays alive, with a progress bar and a Cancel button.
- If the server path fails for any reason (relay asleep or unreachable, no token, GitHub error, a failed run, no answer within 15 minutes) the phone does the work instead and says so. Cancel stops either one (and cancels the GitHub run). Job files in the bucket are deleted after 24 hours.
- A free-tier relay can take up to a minute to wake up; the app waits up to 45 s for it before falling back.

**Like & subscribe clip.** In the Scenes tab choose your clip (stored as `promo/like_and_subscribe.<ext>` in the project folder). Rendered videos get it at the start, in the middle (at the scene change nearest the middle, else a gap between subtitles, else the exact middle) and at the end; tick or untick each position, or switch it off. The clip is scaled to the video's size and frame rate (letterboxed), and silent audio is added if it has none. Without a clip the video is stitched without re-encoding, as before. Claude can check and toggle it with `get_promo` / `set_promo` but cannot upload the file.

**Physics.** When an object is added the app copies its mesh, makes a slightly bigger transparent copy (the collider shell, switch on or off with **Show colliders** in the Scene tab) and gives it a rigid body. `simulate_physics` runs Rapier over the scene: colliders cannot pass through each other, and the result (including pushes, knocks, falls and bounces) is written into the animation keyframes, so it is in the saved files and the render. Claude tunes behaviour with `set_physics` (mode static / driven / dynamic / kinematic, mass, friction, restitution, damping, drive_accel, release_at, velocity, margin, collider on/off) and `set_physics_world` (gravity, units_per_meter, floor_y). Contacts (time, pair, speed) are returned so impact sounds can be timed. Your own keys are kept: edit and simulate again, or `clear_physics_bake` to go back. Editing after a bake marks it stale and render refuses until you simulate again. Colliders are rebuilt from the scene every time you simulate, and the shells you see follow the meshes live, so a collider is always where its mesh is (move, rotate or scale an object, or part of it, and it comes along). A character's collider is a set of body pieces (head, torso, pelvis, arms, legs, hands, feet) fitted to its skin weights that follow the bones frame by frame, so it matches the character's current pose; if a body is pushed out of something, the push-back is written into the hips. Needs `android/setup-three.sh` (it now also copies Rapier into `www/lib/rapier/`).

**Rendering.** Tap **Render video** (or `render_video`): every scene is checked, then the app zips the manifest, the engine, each scene's animation and camera, only the assets and audio actually used, and sends it to the backend you pick with the **GitHub Actions / Kaggle** switch in the Scenes tab. Output is capped at 1280x720 (720x1280 portrait). The render machine saves the mp4 to your Cloudflare R2 bucket, which keeps it two days and then deletes it. The **Videos** tab (when connected to the relay) lists the bucket with **Download** (to the device) and **Delete**.

- *GitHub Actions* (`.github/workflows/render-video.yml`): splits the film into chunks (about 600 frames each), renders up to 20 at once on separate runners, joins them with ffmpeg and mixes audio. Needs the repository + token entered in the app, and the R2 secrets for status and the Videos list.
- *Kaggle*: the relay pushes a notebook, which downloads the package, renders (tries the GPU, else software) and uploads the mp4. Needs `KAGGLE_USERNAME`, `KAGGLE_KEY` and R2 in the relay environment. One render at a time; the 12 h limit applies.
- Setup details: [docs/rendering.md](docs/rendering.md) (workflow, secrets, Kaggle) and [docs/relay-storage.md](docs/relay-storage.md) (R2 bucket, relay environment variables, CORS).

**Good to know**

- Rendering is software WebGL on both backends unless Kaggle's GPU path works; expect seconds per frame per runner. Use `set_render_settings` for lower fps while testing, and render one short scene first.
- Shadows appear only in the final render. Only the clip named in the settings plays for a scene.
- Not yet run end to end on real services: the camera/key maths, package logic, chunk join and relay storage are tested offline; three.js, Rapier, the phone/desktop apps, GitHub, Kaggle and R2 are not. Expect a round of fixes on first use.

## Axes: X sideways, Y forward, Z up

The numeric fields, Claude's tools (`set_transform`, `set_keyframe`, `get_hierarchy`, camera keys, `camera_orbit`, physics velocity) all use: **X sideways (+X is the right of a character that faces +Y), Y forward, Z up**, rotation as Euler XYZ degrees about those axes (turning left or right is rotation about Z). Every object is added facing +Y (the pack's models face +Z in the file, which is +Y in these axes). Characters added together are lined up along +X. Bones and other child nodes keep their own local axes. Internally the engine, the saved animation files and the renderer still use three.js axes (Y up); the conversion happens only at the edge, so saved projects keep working. The 3D gizmo handles in the viewport still draw in engine axes.

## Rig naming

Every bone is named `<CharacterId>__<StandardBone>`, for example `Dennis__LeftForeArm`. Auto-rig uses the Cash & Carry names: Hips (root), Spine, Spine1, Spine2, Neck, Head, Jaw, LeftEye, RightEye, Left/Right Shoulder, Arm, ForeArm, Hand, UpLeg, Leg, Foot, ToeBase. For other characters Claude can use any standard names through `create_armature`. The armature group is `<CharacterId>__Armature`.

Conventions everywhere: +Y is up, characters face +Z, a character's left is +X, rotations are Euler XYZ in degrees (quaternions inside the GLB).

Skinning is automatic: each vertex is weighted to the nearest bone segments (up to four). On the ten Cash & Carry characters the rig maths placed the skeleton correctly and the arms, legs, head and torso went to the right bones in tests on the actual meshes (run offline, not yet seen on a phone). Loose clothing, long hair, capes or tails would do worse. If a joint is off, Claude can adjust `suggest_rig`'s output and call `create_armature`.

## Export format (`scene_export.zip`)

- `scene.glb` – all meshes, textures embedded by the FBX, armatures with skin weights, and every clip as a glTF animation. Node names are unique across the scene. The base pose is the rest (T) pose.
- `scene.json` – objects with bounding boxes, `characters` (armature name and each bone with its standard name and parent), and `clips` (name, duration, fps, loop, animated nodes), plus the axis conventions.

## Claude tools

Library and rig: `list_library`, `add_assets`, `remove_asset`, `get_hierarchy`, `get_mesh_info`, `suggest_rig`, `auto_rig`, `create_armature`, `list_animations`, `apply_clip`. Animation: `set_transform`, `set_keyframe`, `set_morph`, `set_visibility`, `show_between`, `clear_keyframes`, `set_clip`, `list_clips`, `seek`, `play`, `stop`, `reset_pose`, `batch`. Acting: `act`, `edit_action`, `remove_action`, `define_action`, `list_actions`, `get_performance`, `solve_performance`. Parenting: `set_parent`, `get_parents`. Lip sync and dialogue: `get_visemes`, `lip_sync`, `clear_lipsync`, `add_dialogue`. Subtitles: `add_subtitles`, `set_subtitle_style`, `list_subtitles`, `clear_subtitles`. Like-and-subscribe clip: `get_promo`, `set_promo`. Scenes: `begin_scene`, `open_scene`, `list_scenes`, `delete_scene`, `reorder_scenes`, `name_scene`. Audio: `list_audio`, `set_audio`, `clear_audio`, `get_scene_audio`. Physics: `set_physics`, `set_physics_world`, `simulate_physics`, `get_physics`, `clear_physics_bake`. Camera and render: `camera_set_keys`, `camera_orbit`, `camera_clear`, `camera_get`, `set_render_settings`, `render_video`, `render_status`, `get_screenshot`.

## Known limits

- Interpolation is linear (slerp for rotation). Easing comes from adding more keys.
- No IK. A foot that should stay planted needs keys on the leg bones; Claude can work out the angles from bone lengths.
- Large exports pass through Android's JavaScript bridge as base64. Zips beyond roughly 50 MB may fail; split big scenes.
- Tapping a mesh selects it, but bones are selected from the Scene tab.
- Clips embedded in prop and vehicle FBX files (siren_flash, dummy_blink, dummy_talk and so on) are imported when you add the asset. Rig-only animation files are used through `apply_clip`.
- The pack's README says its FBX files were written by a custom exporter and have not been opened in Blender or Unity. They parse fine in my tests, but if one fails to load in the app, tell me the file name.
- Phone memory: a whole city street plus a dozen characters may be too heavy. Add what the shot needs.
