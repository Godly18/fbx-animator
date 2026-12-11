package com.fbxanimator

import android.net.Uri
import android.os.Environment
import android.provider.DocumentsContract
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.util.zip.ZipInputStream

/**
 * The project folder on the device (normally Download/<zip name>/).
 * Holds the unpacked zip assets plus an "animations" folder with the saved work.
 * All paths coming from the web page are resolved safely inside the project root.
 */
class ProjectStore {

    @Volatile
    var root: File? = null

    fun downloads(): File = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)

    fun safeName(name: String): String {
        val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().trim('.')
        return cleaned.ifEmpty { "project" }.take(80)
    }

    /** Resolve a relative path inside the project, or null if it would escape the root. */
    fun resolve(rel: String): File? {
        val r = root ?: return null
        val f = File(r, rel).canonicalFile
        val rc = r.canonicalPath
        return if (f.path == rc || f.path.startsWith(rc + File.separator)) f else null
    }

    /** JSON array of {path,size} for every file in the project, with "/" separators. */
    fun list(): String {
        val r = root ?: return "[]"
        val out = JSONArray()
        val base = r.canonicalPath.length + 1
        r.walkTopDown().filter { it.isFile }.forEach {
            out.put(JSONObject().put("path", it.canonicalPath.substring(base).replace(File.separatorChar, '/')).put("size", it.length()))
        }
        return out.toString()
    }

    fun readText(rel: String): String {
        val f = resolve(rel) ?: return ""
        return if (f.isFile) f.readText(Charsets.UTF_8) else ""
    }

    /** Only the animations folder is writable from the page. Returns "ok" or an error message. */
    fun writeText(rel: String, text: String): String {
        if (!rel.startsWith("animations/") || !rel.endsWith(".json")) return "Refused: only animations/*.json can be written."
        val f = resolve(rel) ?: return "Refused: path is outside the project."
        return try {
            f.parentFile?.mkdirs()
            val tmp = File(f.parentFile, f.name + ".tmp")
            tmp.writeText(text, Charsets.UTF_8)
            if (f.exists()) f.delete()
            if (!tmp.renameTo(f)) return "Could not replace ${f.name}"
            "ok"
        } catch (e: Exception) {
            e.message ?: "write failed"
        }
    }

    /** Audio pack files (audio/<name>) can be written as raw bytes. Returns "ok" or an error message. */
    fun writeBinary(rel: String, bytes: ByteArray): String {
        if (!Regex("^(audio|promo)/[^/\\\\]+$").matches(rel)) return "Refused: only audio/<file> and promo/<file> can be written."
        val f = resolve(rel) ?: return "Refused: path is outside the project."
        return try { f.parentFile?.mkdirs(); f.writeBytes(bytes); "ok" } catch (e: Exception) { e.message ?: "write failed" }
    }

    /** Only the app's own animation files (any .json under animations, except project.json) can be deleted. */
    fun delete(rel: String): Boolean {
        if (Regex("^promo/[^/\\\\]+$").matches(rel)) { // the like-and-subscribe clip
            val pf = resolve(rel) ?: return false
            return pf.isFile && pf.delete()
        }
        if (!rel.startsWith("animations/") || !rel.endsWith(".json") || rel == "animations/project.json") return false
        val f = resolve(rel) ?: return false
        val ok = f.isFile && f.delete()
        if (ok) { // tidy up: remove scene folders that became empty
            val stop = File(root, "animations").canonicalFile
            var d = f.parentFile
            while (d != null && d != stop && d.path.startsWith(stop.path + File.separator) && d.list()?.isEmpty() == true && d.delete()) d = d.parentFile
        }
        return ok
    }

    /**
     * Unpack a zip into the project root, dropping [strip] leading path components so the
     * categories sit directly in the folder. Existing files of the same size are kept (resume / reopen).
     */
    fun extract(input: InputStream, strip: Int, progress: (Int) -> Unit): Int {
        val r = root ?: throw IllegalStateException("No project folder")
        val rc = r.canonicalPath
        var done = 0
        ZipInputStream(BufferedInputStream(input, 1 shl 16), Charsets.UTF_8).use { zin ->
            var e = zin.nextEntry
            while (e != null) {
                if (!e.isDirectory && !e.name.contains("__MACOSX")) {
                    val parts = e.name.split('/').filter { it.isNotEmpty() }
                    val rel = parts.drop(strip).joinToString("/")
                    if (rel.isNotEmpty()) {
                        val out = File(r, rel).canonicalFile
                        if (out.path.startsWith(rc + File.separator)) { // zip-slip guard
                            if (!(out.isFile && e.size >= 0 && out.length() == e.size)) {
                                out.parentFile?.mkdirs()
                                FileOutputStream(out).use { zin.copyTo(it, 1 shl 16) }
                            }
                            done++
                            if (done % 20 == 0) progress(done)
                        }
                    }
                }
                zin.closeEntry()
                e = zin.nextEntry
            }
        }
        progress(done)
        return done
    }

    companion object {
        /** content://...tree/primary:Download/Name  ->  /storage/emulated/0/Download/Name */
        fun treeToFile(uri: Uri): File? {
            val id = DocumentsContract.getTreeDocumentId(uri)
            val i = id.indexOf(':')
            if (i < 0) return null
            val vol = id.substring(0, i)
            val rel = id.substring(i + 1)
            val base = if (vol.equals("primary", true)) Environment.getExternalStorageDirectory() else File("/storage/$vol")
            return File(base, rel)
        }
    }
}
