"use client";

export interface VoiceProcessorController {
  /** Processed MediaStreamTrack to send over WebRTC (gated & filtered) */
  outputTrack: MediaStreamTrack;
  /** Enable/disable the raw microphone capture */
  setMicEnabled: (enabled: boolean) => void;
  /** Enable/disable Discord-style noise suppression & voice gate */
  setNoiseGateEnabled: (enabled: boolean) => void;
  /** Clean up AudioContext, worklet, and underlying raw mic track */
  destroy: () => void;
}

const WORKLET_CODE = `
class PekoVoiceGateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.gateEnabled = true;
    this.noiseFloor = 0.0035;
    this.currentGain = 0;
    this.holdSamples = 0;
    this.voiceBlocks = 0;
    this.reportedSpeaking = false;

    // 12ms lookahead ring buffer so the first syllable is never clipped when gate opens
    const lookaheadSamples = Math.max(128, Math.round(sampleRate * 0.012));
    this.ring = new Float32Array(lookaheadSamples);
    this.ringLen = lookaheadSamples;
    this.writeIdx = 0;

    // Envelope smoothing per sample (~5ms attack, ~85ms release)
    this.attackCoeff = 1 - Math.exp(-1 / (sampleRate * 0.005));
    this.releaseCoeff = 1 - Math.exp(-1 / (sampleRate * 0.085));
    this.holdDuration = Math.round(sampleRate * 0.32);

    this.port.onmessage = (event) => {
      if (event.data && typeof event.data.gateEnabled === "boolean") {
        this.gateEnabled = event.data.gateEnabled;
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output[0]) return true;

    const outCh = output[0];
    const inCh = input && input[0] ? input[0] : null;
    const len = outCh.length;

    if (!inCh) {
      outCh.fill(0);
      if (this.reportedSpeaking) {
        this.reportedSpeaking = false;
        this.port.postMessage({ speaking: false });
      }
      return true;
    }

    // Compute RMS energy and Zero-Crossing Rate on incoming 128-sample block (~2.6ms)
    let sumSq = 0;
    let zeroCrossings = 0;
    let prevSample = inCh[0];
    for (let i = 0; i < len; i++) {
      const s = inCh[i];
      sumSq += s * s;
      if ((s >= 0 && prevSample < 0) || (s < 0 && prevSample >= 0)) {
        zeroCrossings++;
      }
      prevSample = s;
    }
    const rms = Math.sqrt(sumSq / len);
    const zcr = zeroCrossings / len;

    if (!this.gateEnabled) {
      // Bypass gate: still report speaking indicator when voice is present
      const speakingNow = rms > 0.012;
      if (speakingNow !== this.reportedSpeaking) {
        this.reportedSpeaking = speakingNow;
        this.port.postMessage({ speaking: speakingNow });
      }
      for (let i = 0; i < len; i++) {
        outCh[i] = inCh[i];
      }
      return true;
    }

    // Slowly adapt ambient noise floor during non-speech moments
    if (this.holdSamples === 0 && rms < this.noiseFloor * 2.2) {
      const updated = this.noiseFloor * 0.994 + rms * 0.006;
      this.noiseFloor = Math.max(0.0015, Math.min(0.022, updated));
    } else if (rms < this.noiseFloor) {
      const updated = this.noiseFloor * 0.98 + rms * 0.02;
      this.noiseFloor = Math.max(0.0015, Math.min(0.022, updated));
    }

    const openThreshold = Math.max(0.009, this.noiseFloor * 3.2);
    const sustainThreshold = Math.max(0.0055, this.noiseFloor * 2.0);

    // Reject ultra-high-frequency unvoiced click bursts (zcr > 0.42) unless already open
    const looksLikeVoice = rms > openThreshold && zcr < 0.42;
    const sustainingVoice = this.holdSamples > 0 && rms > sustainThreshold;

    if (looksLikeVoice) {
      this.voiceBlocks = Math.min(10, this.voiceBlocks + 1);
    } else {
      this.voiceBlocks = Math.max(0, this.voiceBlocks - 1);
    }

    // Require ~3 consecutive blocks (~8ms) of voice energy to open (ignores isolated keyboard/mouse clicks)
    if (this.voiceBlocks >= 3 || sustainingVoice) {
      this.holdSamples = this.holdDuration;
    }

    const gateOpen = this.holdSamples > 0;
    if (gateOpen !== this.reportedSpeaking) {
      this.reportedSpeaking = gateOpen;
      this.port.postMessage({ speaking: gateOpen });
    }

    for (let i = 0; i < len; i++) {
      if (this.holdSamples > 0) {
        this.holdSamples--;
        this.currentGain += (1.0 - this.currentGain) * this.attackCoeff;
      } else {
        this.currentGain += (0.0 - this.currentGain) * this.releaseCoeff;
        if (this.currentGain < 0.0001) this.currentGain = 0;
      }

      const delayed = this.ring[this.writeIdx];
      this.ring[this.writeIdx] = inCh[i];
      this.writeIdx++;
      if (this.writeIdx >= this.ringLen) this.writeIdx = 0;

      outCh[i] = delayed * this.currentGain;
    }

    return true;
  }
}

registerProcessor("peko-voice-gate", PekoVoiceGateProcessor);
`;

export async function createVoiceProcessor(
  rawAudioTrack: MediaStreamTrack,
  initialGateEnabled: boolean,
  onSpeakingChange: (speaking: boolean) => void
): Promise<VoiceProcessorController> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;

  const ctx = new AudioCtx({ latencyHint: "interactive" });
  const source = ctx.createMediaStreamSource(new MediaStream([rawAudioTrack]));

  // Stage 1: High-pass at 90Hz removes desk thumps, breath pops, AC/fan rumble
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 90;
  highpass.Q.value = 0.707;

  // Stage 2: Low-pass at 7600Hz tames high-frequency mic static and sharp click harmonics
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = "lowpass";
  lowpass.frequency.value = 7600;
  lowpass.Q.value = 0.707;

  // Stage 3: Gentle broadcast compressor so voice volume stays clear and balanced
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -24;
  compressor.knee.value = 18;
  compressor.ratio.value = 3;
  compressor.attack.value = 0.005;
  compressor.release.value = 0.15;

  const destination = ctx.createMediaStreamDestination();

  source.connect(highpass);
  highpass.connect(lowpass);

  let workletNode: AudioWorkletNode | null = null;
  let fallbackCleanup: (() => void) | null = null;
  let gateEnabled = initialGateEnabled;
  let micEnabled = rawAudioTrack.enabled;

  const resumeIfNeeded = () => {
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
  };
  window.addEventListener("pointerdown", resumeIfNeeded);
  window.addEventListener("keydown", resumeIfNeeded);
  resumeIfNeeded();

  try {
    const blob = new Blob([WORKLET_CODE], { type: "application/javascript" });
    const url = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    workletNode = new AudioWorkletNode(ctx, "peko-voice-gate", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });

    workletNode.port.postMessage({ gateEnabled });
    workletNode.port.onmessage = (e) => {
      if (typeof e.data?.speaking === "boolean") {
        onSpeakingChange(micEnabled ? e.data.speaking : false);
      }
    };

    lowpass.connect(workletNode);
    workletNode.connect(compressor);
    compressor.connect(destination);
  } catch {
    // Fallback if AudioWorklet is unavailable: AnalyserNode + smooth GainNode gate
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    const gateGain = ctx.createGain();
    gateGain.gain.value = gateEnabled ? 0 : 1;

    lowpass.connect(analyser);
    lowpass.connect(gateGain);
    gateGain.connect(compressor);
    compressor.connect(destination);

    const timeData = new Float32Array(analyser.fftSize);
    let holdUntil = 0;
    let lastSpeak = false;

    const timer = setInterval(() => {
      resumeIfNeeded();
      if (!micEnabled || rawAudioTrack.readyState !== "live") {
        gateGain.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
        if (lastSpeak) {
          lastSpeak = false;
          onSpeakingChange(false);
        }
        return;
      }

      analyser.getFloatTimeDomainData(timeData);
      let sum = 0;
      for (let i = 0; i < timeData.length; i++) {
        sum += timeData[i] * timeData[i];
      }
      const rms = Math.sqrt(sum / timeData.length);
      const now = performance.now();

      if (!gateEnabled) {
        gateGain.gain.setTargetAtTime(1, ctx.currentTime, 0.01);
        const sp = rms > 0.012;
        if (sp !== lastSpeak) {
          lastSpeak = sp;
          onSpeakingChange(sp);
        }
        return;
      }

      if (rms > 0.013) {
        holdUntil = now + 320;
      }
      const open = now < holdUntil;
      gateGain.gain.setTargetAtTime(
        open ? 1 : 0,
        ctx.currentTime,
        open ? 0.008 : 0.08
      );
      if (open !== lastSpeak) {
        lastSpeak = open;
        onSpeakingChange(open);
      }
    }, 35);

    fallbackCleanup = () => {
      clearInterval(timer);
      analyser.disconnect();
      gateGain.disconnect();
    };
  }

  const outputTrack = destination.stream.getAudioTracks()[0];
  outputTrack.enabled = micEnabled;

  return {
    outputTrack,
    setMicEnabled: (enabled: boolean) => {
      micEnabled = enabled;
      rawAudioTrack.enabled = enabled;
      outputTrack.enabled = enabled;
      if (!enabled) {
        onSpeakingChange(false);
      } else {
        resumeIfNeeded();
      }
    },
    setNoiseGateEnabled: (enabled: boolean) => {
      gateEnabled = enabled;
      resumeIfNeeded();
      if (workletNode) {
        workletNode.port.postMessage({ gateEnabled: enabled });
      }
    },
    destroy: () => {
      window.removeEventListener("pointerdown", resumeIfNeeded);
      window.removeEventListener("keydown", resumeIfNeeded);
      fallbackCleanup?.();
      try {
        workletNode?.disconnect();
        source.disconnect();
        highpass.disconnect();
        lowpass.disconnect();
        compressor.disconnect();
        outputTrack.stop();
        rawAudioTrack.stop();
        void ctx.close();
      } catch {
        // Ignore cleanup errors
      }
    },
  };
}
