package com.fbxanimator

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.PowerManager
import android.provider.DocumentsContract
import android.provider.Settings
import android.util.Base64
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import kotlin.concurrent.thread
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader

class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private var chooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingExport: ByteArray? = null
    private var keepAlive = false
    private val store = ProjectStore()
    private var lastZipUri: Uri? = null

    // zip picker (the web page's <input type="file"> routes through here)
    private val pickFile = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uris = WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        lastZipUri = uris?.firstOrNull() // remembered so the zip can be unpacked into its project folder
        chooserCallback?.onReceiveValue(uris)
        chooserCallback = null
    }

    // Folder picker, used by "Open folder" (mode "open") and when a zip is opened (mode "zip"):
    // the user chooses in the system file manager where the project lives / the zip is unpacked.
    private var treeMode = "open"
    private var pendingStrip = 0
    private val pickTree = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        val mode = treeMode
        treeMode = "open"
        if (uri == null) {
            if (mode == "zip") emit(JSONObject().put("type", "cancelled"))
            return@registerForActivityResult
        }
        val dir = ProjectStore.treeToFile(uri)
        val name = dir?.name.orEmpty()
        if (dir == null || !dir.isDirectory || name.isEmpty() || name == Environment.DIRECTORY_DOWNLOADS) {
            emit(JSONObject().put("type", if (mode == "zip") "cancelled" else "error")
                .put("message", "Pick or create a folder for the project, not Download itself."))
            return@registerForActivityResult
        }
        val existed = File(dir, "animations").isDirectory
        File(dir, "animations").mkdirs()
        store.root = dir.canonicalFile
        if (mode == "zip") {
            val uriZip = lastZipUri
            emit(JSONObject().put("type", "projectStarted").put("name", name).put("root", dir.path).put("existed", existed))
            if (uriZip == null) {
                emit(JSONObject().put("type", "error").put("message", "No zip was picked."))
            } else {
                val strip = pendingStrip
                thread(name = "unzip") {
                    try {
                        val n = contentResolver.openInputStream(uriZip)!!.use { store.extract(it, strip) { c -> emit(JSONObject().put("type", "progress").put("done", c)) } }
                        emit(JSONObject().put("type", "extracted").put("files", n).put("root", dir.path))
                    } catch (e: Exception) {
                        emit(JSONObject().put("type", "error").put("message", "Unpacking failed: ${e.message}"))
                    }
                }
            }
        } else {
            emit(JSONObject().put("type", "folderPicked").put("name", name).put("root", dir.path))
        }
    }

    private fun launchTreePicker(mode: String) {
        treeMode = mode
        runOnUiThread {
            val start = DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:Download")
            pickTree.launch(start)
        }
    }

    private val askLegacyStorage = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

    // events to the web page (progress, folder picked, errors)
    private fun emit(ev: JSONObject) {
        web.post { web.evaluateJavascript("window.__projectEvent && window.__projectEvent(${ev})", null) }
    }

    private fun hasStorageAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= 30) Environment.isExternalStorageManager()
        else ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED

    private fun requestStorageAccess() {
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                startActivity(Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")))
            } catch (e: Exception) {
                startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
            }
        } else {
            askLegacyStorage.launch(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE))
        }
    }

    private fun needsPermission() = JSONObject().put("ok", false).put("needs_permission", true)
        .put("error", "Allow \"All files access\" for FBX Animator in the screen that just opened, come back, then try again.")
        .toString()

    // save dialog for the exported zip
    private val createDoc = registerForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        val bytes = pendingExport
        pendingExport = null
        if (uri == null || bytes == null) return@registerForActivityResult
        try {
            contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
            Toast.makeText(this, "Saved export (${bytes.size / 1024} KB)", Toast.LENGTH_SHORT).show()
        } catch (e: Exception) {
            Toast.makeText(this, "Save failed: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    // Android 13+ asks before showing the "linked" notification; the service runs either way.
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        askBatteryExemption()
    }

    // Start or stop the background service. Called from the web page when Connect/Disconnect is tapped.
    private fun applyKeepAlive(on: Boolean) {
        keepAlive = on
        val svc = Intent(this, KeepAliveService::class.java)
        if (on) {
            ContextCompat.startForegroundService(this, svc)
            // keep the WebView's renderer at normal priority while the app is in the background
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            if (Build.VERSION.SDK_INT >= 33 &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                askBatteryExemption()
            }
        } else {
            stopService(svc)
            web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
        }
    }

    // Ask once to be exempt from battery optimisation, so Android does not freeze the link with the screen off.
    private fun askBatteryExemption() {
        val prefs = getSharedPreferences("link", Context.MODE_PRIVATE)
        if (prefs.getBoolean("asked_battery", false)) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(packageName)) return
        prefs.edit().putBoolean("asked_battery", true).apply()
        try {
            startActivity(
                Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))
            )
        } catch (e: Exception) {
            // no settings screen available: ignore
        }
    }

    inner class Bridge {
        // ---- project folders (a folder the user picks, with an animations folder inside) ----

        /**
         * A zip was just opened: show the system file manager so the user picks (or creates) the folder
         * to unpack it into. The result arrives as "projectStarted" (then "extracted") events, or "cancelled".
         */
        @JavascriptInterface
        fun startProject(name: String, strip: Int): String {
            if (!hasStorageAccess()) { runOnUiThread { requestStorageAccess() }; return needsPermission() }
            if (lastZipUri == null) return JSONObject().put("ok", false).put("error", "No zip was picked.").toString()
            pendingStrip = strip
            launchTreePicker("zip")
            return JSONObject().put("ok", true).put("pending", true).toString()
        }

        /** Open the system folder picker; the result arrives as a "folderPicked" event. */
        @JavascriptInterface
        fun pickProjectFolder(): String {
            if (!hasStorageAccess()) { runOnUiThread { requestStorageAccess() }; return needsPermission() }
            launchTreePicker("open")
            return JSONObject().put("ok", true).put("pending", true).toString()
        }

        // An exception (or running out of memory) thrown out of a bridge method kills the whole app, so each one is guarded.
        @JavascriptInterface fun listProject(): String = try { store.list() } catch (e: Throwable) { "[]" }
        @JavascriptInterface fun readProjectFile(rel: String): String = try { store.readText(rel) } catch (e: Throwable) { "" }
        @JavascriptInterface fun writeProjectFile(rel: String, text: String): String =
            try { store.writeText(rel, text) } catch (e: Throwable) { e.message ?: "write failed" }
        @JavascriptInterface fun deleteProjectFile(rel: String): Boolean = try { store.delete(rel) } catch (e: Throwable) { false }
        @JavascriptInterface fun writeProjectBinary(rel: String, base64: String): String =
            try { store.writeBinary(rel, Base64.decode(base64, Base64.DEFAULT)) } catch (e: Throwable) { e.message ?: "write failed" }

        /** Download an https file (a rendered video from the bucket) into the Downloads folder with the system download manager. */
        @JavascriptInterface
        fun downloadFile(url: String, name: String) {
            if (!url.startsWith("https://")) return
            runOnUiThread {
                try {
                    val req = DownloadManager.Request(Uri.parse(url))
                        .setTitle(store.safeName(name))
                        .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, store.safeName(name))
                    (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(req)
                } catch (e: Exception) {
                    Toast.makeText(this@MainActivity, "Download failed: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }

        /** Open an https link (the GitHub run or the finished video) in the phone's browser. */
        @JavascriptInterface
        fun openUrl(url: String) {
            if (!url.startsWith("https://")) return
            runOnUiThread { try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (e: Exception) { } }
        }

        @JavascriptInterface
        fun setKeepAlive(on: Boolean) {
            runOnUiThread { applyKeepAlive(on) }
        }

        @JavascriptInterface
        fun saveFile(name: String, base64: String) {
            try {
                pendingExport = Base64.decode(base64, Base64.DEFAULT)
                runOnUiThread { try { createDoc.launch(name) } catch (e: Exception) { } }
            } catch (e: Throwable) {
                runOnUiThread { Toast.makeText(this@MainActivity, "Export failed: ${e.message}", Toast.LENGTH_LONG).show() }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // keep the screen awake while Claude is driving the scene
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        web = WebView(this)
        setContentView(web)

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            // lets the page fetch files of the open project folder: /project/<relative path>
            .addPathHandler("/project/", WebViewAssetLoader.PathHandler { path ->
                val f = store.resolve(path)
                if (f != null && f.isFile) WebResourceResponse("application/octet-stream", null, FileInputStream(f)) else null
            })
            .build()

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW // lets ws:// work while testing
            mediaPlaybackRequiresUserGesture = false
        }
        web.addJavascriptInterface(Bridge(), "Android")

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                try { loader.shouldInterceptRequest(request.url) } catch (e: Throwable) { null }

            // When Android kills the WebView's renderer (usually out of memory on a big scene) the default is to
            // crash the whole app. Instead reopen the screen; the project autosaves, so open the folder again.
            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                Toast.makeText(this@MainActivity, "The 3D view ran out of memory and was restarted. Your project is autosaved; open the folder again.", Toast.LENGTH_LONG).show()
                runOnUiThread { recreate() }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                chooserCallback?.onReceiveValue(null)
                chooserCallback = callback
                return try {
                    pickFile.launch(params.createIntent())
                    true
                } catch (e: Exception) {
                    chooserCallback = null
                    false
                }
            }
        }
        web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")

        // While linked, Back sends the app to the background instead of closing it.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (keepAlive) {
                    moveTaskToBack(true)
                } else {
                    isEnabled = false
                    onBackPressedDispatcher.onBackPressed()
                }
            }
        })
    }

    /** Android says memory is short: let the page drop its caches (and tell the user once). */
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            try { web.evaluateJavascript("window.__lowMemory && window.__lowMemory()", null) } catch (e: Throwable) { }
        }
    }

    override fun onDestroy() {
        if (isFinishing) stopService(Intent(this, KeepAliveService::class.java))
        web.destroy()
        super.onDestroy()
    }
}
