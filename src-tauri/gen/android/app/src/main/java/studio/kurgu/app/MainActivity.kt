package studio.kurgu.app

import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  // The page decides what "back" closes (src/lib/back.ts), not the WebView's history.
  override val handleBackNavigation: Boolean = false

  override fun onCreate(savedInstanceState: Bundle?) {
    // The native side runs once per process and quits with its first screen. When Android
    // makes a second one (task cleared and reopened), begin again in a fresh process.
    if (created) {
      startActivity(Intent.makeRestartActivityTask(componentName))
      Runtime.getRuntime().exit(0)
    }
    created = true
    // The editor is dark whatever the phone's theme is: light icons on the system bars.
    val bars = SystemBarStyle.dark(Color.TRANSPARENT)
    enableEdgeToEdge(bars, bars)
    super.onCreate(savedInstanceState)
    // Keep the page clear of the status and navigation bars, the camera cut-out and the
    // keyboard: the WebView does not report all of them to the page on every version.
    val root = findViewById<View>(android.R.id.content)
    root.setBackgroundColor(Color.rgb(17, 17, 19))
    ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
      val i = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      v.setPadding(i.left, i.top, i.right, i.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    webView.addJavascriptInterface(Host(), "KurguHost")
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        webView.evaluateJavascript("!!(window.__kurguBack && window.__kurguBack())") { closed ->
          // Nothing left to close: step aside, keeping the open project alive.
          if (closed != "true") moveTaskToBack(true)
        }
      }
    })
  }

  companion object {
    private var created = false
  }

  /** What the page asks of the phone. */
  inner class Host {
    /** Opens a web address in the app that handles it (Instagram, TikTok, X) or the browser. */
    @JavascriptInterface
    fun openUrl(url: String): Boolean {
      val uri = Uri.parse(url)
      if (uri.scheme != "https") return false
      return try {
        startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
      } catch (e: ActivityNotFoundException) {
        false
      }
    }

    /** The name of a picked file ("" when unknown): its content:// address does not carry it. */
    @JavascriptInterface
    fun displayName(uri: String): String = try {
      val u = Uri.parse(uri)
      if (u.scheme != "content") ""
      else contentResolver.query(u, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { c -> if (c.moveToFirst()) c.getString(0) else null } ?: ""
    } catch (e: Exception) {
      ""
    }

    /** Deletes a file the save screen just made, only while it is still empty (the export was cancelled or failed). */
    @JavascriptInterface
    fun discardEmpty(uri: String) {
      try {
        val u = Uri.parse(uri)
        if (!DocumentsContract.isDocumentUri(this@MainActivity, u)) return
        val empty = contentResolver.openFileDescriptor(u, "r")?.use { it.statSize == 0L } ?: false
        if (empty) DocumentsContract.deleteDocument(contentResolver, u)
      } catch (e: Exception) {
        // Not allowed there: the empty file stays.
      }
    }

    /** Keeps the screen on while a video plays or is exported. */
    @JavascriptInterface
    fun keepAwake(on: Boolean) = runOnUiThread {
      if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }
}
