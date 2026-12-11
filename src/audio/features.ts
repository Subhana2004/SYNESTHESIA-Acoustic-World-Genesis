export interface AcousticFeatures {
  timestamp: number
  rms: number
  pitchHz: number | null
  pitchConfidence: number
  spectralCentroidHz: number
  onsetStrength: number
  isSilent: boolean
}

export interface AcousticControls {
  elevation: number
  intensity: number
  roughness: number
  pitchAvailable: boolean
}

export interface AtmosphereControls {
  spectralBlend: number
  onsetPulse: number
  energy: number
  pitchTone: number
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

export function mapAtmosphere(f: AcousticFeatures): AtmosphereControls {
  // A logarithmic range gives useful control across low and high spectral-centroid values.
  const minHz = 250
  const maxHz = 6000
  const safeCentroid = clamp(f.spectralCentroidHz, minHz, maxHz)
  const spectralBlend = clamp(Math.log(safeCentroid / minHz) / Math.log(maxHz / minHz), 0, 1)
  return {
    spectralBlend,
    onsetPulse: f.isSilent ? 0 : clamp(f.onsetStrength, 0, 1),
    energy: f.isSilent ? 0 : clamp((f.rms - 0.012) / 0.22, 0, 1),
    pitchTone: f.isSilent || f.pitchHz === null || f.pitchConfidence < 0.72
      ? 0.35
      : clamp(Math.log2(f.pitchHz / 65) / Math.log2(1000 / 65), 0, 1),
  }
}

export function estimatePitch(samples: Float32Array, sampleRate: number): { pitchHz: number | null; confidence: number } {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) return { pitchHz: null, confidence: 0 }
  // A 2x decimation keeps the 65–1000 Hz pitch band intact while reducing
  // the quadratic autocorrelation work by roughly four times.
  const stride = 2
  const n = Math.floor(samples.length / stride)
  if (n < 32) return { pitchHz: null, confidence: 0 }
  const effectiveRate = sampleRate / stride
  let mean = 0
  for (let i = 0; i < n; i++) mean += samples[i * stride]
  mean /= n
  let energy = 0
  for (let i = 0; i < n; i++) energy += (samples[i * stride] - mean) ** 2
  if (energy / n < 0.00002) return { pitchHz: null, confidence: 0 }

  const minLag = Math.max(2, Math.floor(effectiveRate / 1000) - 1)
  const maxLag = Math.min(Math.ceil(effectiveRate / 65) + 1, Math.floor(n / 2))
  let bestLag = -1
  let best = 0
  const correlations = new Float32Array(maxLag + 1)
  for (let lag = minLag; lag <= maxLag; lag++) {
    let cross = 0, left = 0, right = 0
    for (let i = 0; i < n - lag; i++) {
      const a = samples[i * stride] - mean
      const b = samples[(i + lag) * stride] - mean
      cross += a * b
      left += a * a
      right += b * b
    }
    // Normalized square difference (McLeod Pitch Method).
    const denom = left + right
    const corr = denom > 0 ? 2 * cross / denom : 0
    correlations[lag] = corr
    if (corr > best) best = corr
  }
  const threshold = Math.max(0.72, best * 0.97)
  for (let lag = minLag; lag <= maxLag; lag++) {
    const current = correlations[lag]
    const previous = lag > minLag ? correlations[lag - 1] : -Infinity
    const next = lag < maxLag ? correlations[lag + 1] : -Infinity
    if (current >= threshold && current >= previous && current >= next) {
      bestLag = lag
      break
    }
  }
  if (bestLag < 0 || best < 0.72) return { pitchHz: null, confidence: clamp(best, 0, 1) }
  // Sub-sample peak interpolation reduces integer-lag quantization.
  const center = correlations[bestLag]
  let offset = 0
  if (bestLag > minLag && bestLag < maxLag) {
    const left = correlations[bestLag - 1]
    const right = correlations[bestLag + 1]
    const curvature = left - 2 * center + right
    if (curvature < -1e-8) offset = clamp(0.5 * (left - right) / curvature, -0.5, 0.5)
  }
  const pitchHz = effectiveRate / (bestLag + offset)
  if (pitchHz < 64 || pitchHz > 1001) return { pitchHz: null, confidence: 0 }
  return { pitchHz: clamp(pitchHz, 65, 1000), confidence: clamp(center, 0, 1) }
}

// Byte analyser values represent logarithmic decibels, not linear magnitude.
export function spectralTexture(spectrum: Uint8Array, sampleRate: number, minDb = -100, maxDb = -30) {
  let total = 0, weighted = 0, bass = 0, mid = 0, treble = 0
  for (let i = 0; i < spectrum.length; i++) {
    if (spectrum[i] === 0) continue
    const hz = i * sampleRate / (2 * spectrum.length)
    const magnitude = 10 ** ((minDb + spectrum[i] / 255 * (maxDb - minDb)) / 20)
    total += magnitude
    weighted += hz * magnitude
    if (hz < 250) bass += magnitude
    else if (hz < 2000) mid += magnitude
    else treble += magnitude
  }
  return total > 0 ? { centroid: weighted / total, bass: bass / total, mid: mid / total, treble: treble / total }
    : { centroid: 0, bass: 0, mid: 0, treble: 0 }
}

export function extractFeatures(time: Float32Array, spectrum: Uint8Array, sampleRate: number, previousRms = 0, timestamp = performance.now()): AcousticFeatures {
  let sum = 0
  for (let i = 0; i < time.length; i++) sum += time[i] * time[i]
  const rms = Math.sqrt(sum / Math.max(1, time.length))
  const pitch = estimatePitch(time, sampleRate)
  let weighted = 0, total = 0
  for (let i = 0; i < spectrum.length; i++) {
    const magnitude = spectrum[i] / 255
    weighted += (i / spectrum.length) * (sampleRate / 2) * magnitude
    total += magnitude
  }
  return {
    timestamp, rms, pitchHz: pitch.pitchHz, pitchConfidence: pitch.confidence,
    spectralCentroidHz: total > 0 ? weighted / total : 0,
    onsetStrength: clamp((rms - previousRms) * 8, 0, 1),
    isSilent: rms < 0.012,
  }
}

export function mapAcoustics(f: AcousticFeatures): AcousticControls {
  const pitchAvailable = f.pitchHz !== null && f.pitchConfidence >= 0.72
  const pitch = pitchAvailable ? f.pitchHz as number : 180
  return {
    elevation: clamp(Math.log2(pitch / 65) / Math.log2(1000 / 65), 0, 1),
    intensity: clamp((f.rms - 0.012) / 0.22, 0, 1),
    roughness: pitchAvailable ? clamp(1 - f.pitchConfidence, 0, 1) : 0.35,
    pitchAvailable,
  }
}
