package dev.dsh.androidassistant

import com.google.gson.stream.JsonReader
import com.google.gson.stream.JsonToken

// 手势帧的字段上限。坐标是设备像素，6 指 × 16 点 × 5 位数在 4 KB 行限制内
// 转义后也绰绰有余；超出即整帧非法。
internal const val MAX_FINGERS = 6
internal const val MAX_POINTS = 16
internal const val MAX_DURATION_MS = 5_000L
internal const val MAX_COORDINATE = 65_535
internal const val MAX_STROKES_TEXT = 2_500

// 单点点击忽略时长；多段滑动缺省 300ms，见 GestureService。
internal const val DEFAULT_STROKE_DURATION_MS = 300L

internal data class GesturePoint(val x: Int, val y: Int)

/** One finger: a path of device-pixel points plus an optional total duration. */
internal data class GestureStroke(val points: List<GesturePoint>, val durationMs: Long?)

private val unsigned = Regex("(?:0|[1-9][0-9]{0,4})")

/**
 * Strict parser for the `strokes` field of a `gesture` frame: a JSON array of
 * 1..[MAX_FINGERS] stroke objects, each `{"points":[{"x":int,"y":int},...],
 * "durationMs":int?}`. Coordinates are unsigned integers within
 * [MAX_COORDINATE], duration is an integer within [MAX_DURATION_MS], no unknown
 * or duplicate fields, no floats, no trailing text. Anything else throws, which
 * ends the session like any other invalid frame. The double-encoded string
 * keeps the outer frame parser scalar-only (no nested data).
 */
internal fun parseGestureStrokes(text: String): List<GestureStroke> {
    require(text.length <= MAX_STROKES_TEXT) { "Strokes text too long" }
    return JsonReader(text.reader()).use { reader ->
        reader.beginArray()
        val strokes = mutableListOf<GestureStroke>()
        while (reader.hasNext()) {
            require(strokes.size < MAX_FINGERS) { "Too many fingers" }
            strokes += readStroke(reader)
        }
        require(strokes.isNotEmpty()) { "At least one finger" }
        reader.endArray()
        require(reader.peek() == JsonToken.END_DOCUMENT)
        strokes
    }
}

private fun readStroke(reader: JsonReader): GestureStroke {
    reader.beginObject()
    var points: List<GesturePoint>? = null
    var durationMs: Long? = null
    while (reader.hasNext()) {
        when (reader.nextName()) {
            "points" -> { require(points == null); points = readPoints(reader) }
            "durationMs" -> { require(durationMs == null); durationMs = readNumber(reader, MAX_DURATION_MS) }
            else -> error("Unknown stroke field")
        }
    }
    reader.endObject()
    return GestureStroke(requireNotNull(points) { "Missing points" }, durationMs)
}

private fun readPoints(reader: JsonReader): List<GesturePoint> {
    reader.beginArray()
    val points = mutableListOf<GesturePoint>()
    while (reader.hasNext()) {
        require(points.size < MAX_POINTS) { "Too many points" }
        reader.beginObject()
        var x: Int? = null
        var y: Int? = null
        while (reader.hasNext()) {
            when (reader.nextName()) {
                "x" -> { require(x == null); x = readNumber(reader, MAX_COORDINATE.toLong()).toInt() }
                "y" -> { require(y == null); y = readNumber(reader, MAX_COORDINATE.toLong()).toInt() }
                else -> error("Unknown point field")
            }
        }
        reader.endObject()
        points += GesturePoint(requireNotNull(x) { "Missing x" }, requireNotNull(y) { "Missing y" })
    }
    reader.endArray()
    require(points.isNotEmpty()) { "A stroke needs at least one point" }
    return points
}

/** Unsigned integer literal bounded by [max]; floats, signs and exponents fail. */
private fun readNumber(reader: JsonReader, max: Long): Long {
    require(reader.peek() == JsonToken.NUMBER)
    val literal = reader.nextString()
    require(literal.matches(unsigned) && literal.toLong() <= max)
    return literal.toLong()
}