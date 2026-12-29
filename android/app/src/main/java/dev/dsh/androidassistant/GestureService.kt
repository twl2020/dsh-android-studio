package dev.dsh.androidassistant

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent

/**
 * Injects multi-finger gestures with [dispatchGesture] — no root, no adb shell.
 * The user enables this service once in system settings ("无障碍"); until then
 * [inject] answers with a failure so the session replies with a refused
 * `gestureAck` and the host can fall back to adb input.
 */
class GestureService : AccessibilityService() {
    companion object {
        private const val NO_SERVICE = "无障碍服务未开启，无法注入手势。"
        private const val FAILED = "手势注入失败。"

        @Volatile private var live: GestureService? = null

        /**
         * Calls [done] exactly once: synchronously when the service is not
         * connected, otherwise asynchronously with the gesture result. Safe to
         * call from the protocol thread.
         */
        internal fun inject(strokes: List<GestureStroke>, done: (Boolean, String?) -> Unit) {
            val service = live
            if (service == null) {
                done(false, NO_SERVICE)
                return
            }
            service.dispatch(strokes, done)
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        live = this
    }

    override fun onDestroy() {
        live = null
        super.onDestroy()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent) = Unit

    override fun onInterrupt() = Unit

    private fun dispatch(strokes: List<GestureStroke>, done: (Boolean, String?) -> Unit) {
        val width = resources.displayMetrics.widthPixels
        val height = resources.displayMetrics.heightPixels
        val builder = GestureDescription.Builder()
        for (stroke in strokes) {
            // All fingers start together at t=0: one stroke per finger. A single
            // point is a click; its duration is ignored by the framework.
            val path = Path()
            val first = stroke.points.first()
            path.moveTo(clamp(first.x, width), clamp(first.y, height))
            for (point in stroke.points.drop(1)) {
                path.lineTo(clamp(point.x, width), clamp(point.y, height))
            }
            val duration = (stroke.durationMs ?: DEFAULT_STROKE_DURATION_MS).coerceAtLeast(1L)
            builder.addStroke(GestureDescription.StrokeDescription(path, 0L, duration))
        }
        // SDK 35 passes results through the GestureResultCallback class: the
        // framework invokes exactly one of onCompleted / onCancelled.
        val posted = runCatching {
            dispatchGesture(builder.build(),
                object : GestureResultCallback() {
                    override fun onCompleted(gesture: GestureDescription) { done(true, null) }
                    override fun onCancelled(gesture: GestureDescription) { done(false, FAILED) }
                },
                Handler(Looper.getMainLooper()))
        }.getOrDefault(false)
        if (!posted) done(false, FAILED)
    }

    /** Coordinates arrive in device pixels; clamp them into the visible screen. */
    private fun clamp(value: Int, extent: Int): Float =
        value.coerceIn(0, (extent - 1).coerceAtLeast(0)).toFloat()
}