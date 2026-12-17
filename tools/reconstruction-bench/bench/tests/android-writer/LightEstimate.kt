// The one ARCore type the writer's compilation unit mentions. Nothing in the fixture calls it.
package com.google.ar.core

class LightEstimate {
    enum class State { VALID, NOT_VALID }
    val state: State = State.NOT_VALID
    val environmentalHdrMainLightDirection: FloatArray = FloatArray(3)
    val environmentalHdrMainLightIntensity: FloatArray = FloatArray(3)
    val pixelIntensity: Float = 0f
    fun getColorCorrection(out: FloatArray, offset: Int) {}
}
