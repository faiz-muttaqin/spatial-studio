// Builds a capture bundle with the Android companion's own ScanBundleWriter, from frames listed in a TSV.
// Compiled and run on a plain JVM by make-fixture.sh; no device and no Android SDK.
import com.faizmuttaqin.spatialstudio.scan.*
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.io.File

fun floats(s: String) = s.split(",").map { it.toFloat() }.toFloatArray()

fun intrinsics(s: String): Intrinsics? =
    if (s == "null") null else s.split(",").map { it.toDouble() }.let { Intrinsics(it[0], it[1], it[2], it[3]) }

fun main(args: Array<String>) {
    val dir = File(args[0])
    val keyframes = ArrayList<KeyframeRecord>()
    val depth = ArrayList<DepthRecord>()
    val trajectory = ArrayList<TrajectorySample>()
    File(args[1]).readLines().forEach { line ->
        val c = line.split("\t")
        val id = c[0]
        val t = c[1].toLong()
        val pose = floats(c[5])
        keyframes += KeyframeRecord(id, t, "keyframes/$id.jpg", c[2].toInt(), c[3].toInt(), intrinsics(c[4]), pose, c[6])
        depth += DepthRecord("depth-$id", id, t + 100, c[7].toInt(), c[8].toInt(), "depth/$id.u16", "depth/$id.conf.u8", c[10], intrinsics(c[9])!!)
        trajectory += TrajectorySample(0, t, pose)
    }
    val square = floatArrayOf(-0.15f, -0.15f, 0.15f, -0.15f, 0.15f, 0.15f, -0.15f, 0.15f)
    fun level(y: Float) = floatArrayOf(1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f, 0f, 2.5f, y, 1.9f, 1f)
    ScanBundleWriter(dir).finalize(
        BundleInput(
            sessionId = "00000000-0000-4000-8000-000000000055",
            projectId = null,
            createdAtMs = 1_797_465_600_000L,
            appVersion = "reconstruction-bench-fixture",
            device = DeviceInfo("Synthetic", "No device", "none"),
            nativeCapabilities = buildJsonObject {
                putJsonObject("arcore") {
                    put("availability", "synthetic")
                    put("depth", true)
                    put("rawDepth", true)
                }
                put("cameras", buildJsonArray {})
                putJsonObject("sensors") {}
                putJsonObject("device") {
                    put("manufacturer", "Synthetic")
                    put("model", "No device")
                    put("sdkInt", 0)
                    put("webViewVersion", "none")
                }
            },
            capabilitiesProbedAtMs = 1_797_465_600_000L,
            trajectory = trajectory,
            keyframes = keyframes,
            depth = depth,
            planes = listOf(
                PlaneRecord("floor", "horizontal-up", level(0f), 0.3f, 0.3f, square, null, "tracking"),
                PlaneRecord("ceiling", "horizontal-down", level(2.6f), 0.3f, 0.3f, square, null, "tracking"),
            ),
            points = floatArrayOf(),
            voxelSizeM = 0.02,
            minConfidence = 0.5f,
            trackingLossCount = 0,
            warnings = listOf("synthetic-fixture"),
            startTimestampNs = trajectory.first().timestampNs,
            sensorOrientationDeg = 90,
            arcore = buildJsonObject { put("depthKind", "raw") },
        ),
    )
}
