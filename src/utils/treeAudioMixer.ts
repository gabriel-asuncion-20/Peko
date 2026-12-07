"use client";

/**
 * Tree Mix-Minus Audio Router for P2P Sub-host Cascading.
 *
 * For every connected tree neighbor `N_i`:
 *   outgoingStream(N_i) = localVoiceTrack + sum_{j != i}(incomingNeighborStream(N_j))
 *
 * This guarantees all up-to-10 participants across Root Host, Sub-hosts, and Leaf nodes
 * hear everyone else in real time over 1 audio track per link with zero echo.
 */
type SinkableAudioContext = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SinkableAudioElement = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export class TreeAudioMixer {
  private ctx: SinkableAudioContext;
  private localSource: MediaStreamAudioSourceNode | null = null;
  private localGain: GainNode;
  private speakerGain: GainNode;
  private fallbackSpeakerDest: MediaStreamAudioDestinationNode | null = null;
  private fallbackSpeakerEl: SinkableAudioElement | null = null;

  // Outgoing Mix-Minus bus per neighbor peerId
  private outputs = new Map<
    string,
    {
      dest: MediaStreamAudioDestinationNode;
      localLinkGain: GainNode;
    }
  >();

  // Incoming audio source per neighbor peerId + cross-links to other neighbors' outputs
  private inputs = new Map<
    string,
    {
      source: MediaStreamAudioSourceNode;
      keepAliveAudio: HTMLAudioElement;
      crossGains: Map<string, GainNode>; // targetNeighborId -> GainNode
    }
  >();

  constructor(
    initialLocalTrack: MediaStreamTrack | null,
    initialVoiceVolumePct = 100
  ) {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    this.ctx = new AudioCtx({ latencyHint: "interactive" });
    this.localGain = this.ctx.createGain();
    this.localGain.gain.value = 1;

    this.speakerGain = this.ctx.createGain();
    this.speakerGain.gain.value = Math.max(
      0,
      Math.min(2, initialVoiceVolumePct / 100)
    );

    if (typeof this.ctx.setSinkId === "function") {
      this.speakerGain.connect(this.ctx.destination);
    } else if (
      typeof HTMLMediaElement !== "undefined" &&
      "setSinkId" in HTMLMediaElement.prototype
    ) {
      this.fallbackSpeakerDest = this.ctx.createMediaStreamDestination();
      this.speakerGain.connect(this.fallbackSpeakerDest);
      const outEl = document.createElement("audio") as SinkableAudioElement;
      outEl.autoplay = true;
      outEl.setAttribute("playsinline", "true");
      outEl.srcObject = this.fallbackSpeakerDest.stream;
      outEl.play().catch(() => {});
      this.fallbackSpeakerEl = outEl;
    } else {
      this.speakerGain.connect(this.ctx.destination);
    }

    if (initialLocalTrack) {
      this.setLocalTrack(initialLocalTrack);
    }

    window.addEventListener("pointerdown", this.resume);
    window.addEventListener("keydown", this.resume);
  }

  private resume = () => {
    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  };

  setVoiceVolume(volumePct: number) {
    this.resume();
    const clamped = Math.max(0, Math.min(2, volumePct / 100));
    this.speakerGain.gain.setTargetAtTime(clamped, this.ctx.currentTime, 0.015);
    if (this.fallbackSpeakerEl) {
      this.fallbackSpeakerEl.play().catch(() => {});
    }
  }

  async setOutputDevice(deviceId: string) {
    this.resume();
    const sink = deviceId === "default" ? "" : deviceId;
    try {
      if (typeof this.ctx.setSinkId === "function") {
        await this.ctx.setSinkId(sink);
      } else if (
        this.fallbackSpeakerEl &&
        typeof this.fallbackSpeakerEl.setSinkId === "function"
      ) {
        await this.fallbackSpeakerEl.setSinkId(sink);
      }
    } catch {
      // Fallback to default output if selected sink became unavailable
      try {
        if (typeof this.ctx.setSinkId === "function") {
          await this.ctx.setSinkId("");
        }
      } catch {
        // Ignore
      }
    }
  }

  setLocalTrack(track: MediaStreamTrack | null) {
    this.resume();
    if (this.localSource) {
      try {
        this.localSource.disconnect();
      } catch {
        // Ignore
      }
      this.localSource = null;
    }
    if (track && track.readyState === "live") {
      this.localSource = this.ctx.createMediaStreamSource(
        new MediaStream([track])
      );
      this.localSource.connect(this.localGain);
    }
  }

  /**
   * Creates or returns the dedicated Mix-Minus outbound audio MediaStreamTrack for neighbor `peerId`.
   */
  getOrCreateOutputTrack(peerId: string): MediaStreamTrack {
    this.resume();
    const existing = this.outputs.get(peerId);
    if (existing) {
      return existing.dest.stream.getAudioTracks()[0];
    }

    const dest = this.ctx.createMediaStreamDestination();
    const localLinkGain = this.ctx.createGain();
    localLinkGain.gain.value = 1;
    this.localGain.connect(localLinkGain);
    localLinkGain.connect(dest);

    this.outputs.set(peerId, { dest, localLinkGain });

    // Connect all ALREADY-existing inputs from OTHER neighbors (inPeerId !== peerId) into this new output
    for (const [inPeerId, inputEntry] of this.inputs.entries()) {
      if (inPeerId === peerId) continue;
      if (!inputEntry.crossGains.has(peerId)) {
        const g = this.ctx.createGain();
        g.gain.value = 1;
        inputEntry.source.connect(g);
        g.connect(dest);
        inputEntry.crossGains.set(peerId, g);
      }
    }

    return dest.stream.getAudioTracks()[0];
  }

  /**
   * Registers incoming audio stream from neighbor `peerId`:
   * 1) Plays it locally for this user via hidden <audio> (also avoids Chromium WebRTC WebAudio pull bug).
   * 2) Routes it to every OTHER neighbor's Mix-Minus output (`targetId !== peerId`).
   */
  setNeighborInputStream(peerId: string, stream: MediaStream) {
    this.resume();
    this.removeNeighborInput(peerId);

    if (stream.getAudioTracks().length === 0) return;

    // Hidden muted HTMLAudioElement keeps Chromium WebRTC pulling RTP packets while WebAudio speakerGain controls 0%-200% local volume
    const audioEl = document.createElement("audio");
    audioEl.autoplay = true;
    audioEl.muted = true;
    audioEl.setAttribute("playsinline", "true");
    audioEl.srcObject = stream;
    audioEl.play().catch(() => {});

    const source = this.ctx.createMediaStreamSource(stream);
    source.connect(this.speakerGain);
    const crossGains = new Map<string, GainNode>();

    for (const [outPeerId, outEntry] of this.outputs.entries()) {
      if (outPeerId === peerId) continue; // Mix-Minus: NEVER feed a neighbor back to itself!
      const g = this.ctx.createGain();
      g.gain.value = 1;
      source.connect(g);
      g.connect(outEntry.dest);
      crossGains.set(outPeerId, g);
    }

    this.inputs.set(peerId, {
      source,
      keepAliveAudio: audioEl,
      crossGains,
    });
  }

  removeNeighborInput(peerId: string) {
    const existing = this.inputs.get(peerId);
    if (!existing) return;
    for (const g of existing.crossGains.values()) {
      try {
        g.disconnect();
      } catch {
        // Ignore
      }
    }
    try {
      existing.source.disconnect();
      existing.keepAliveAudio.pause();
      existing.keepAliveAudio.srcObject = null;
    } catch {
      // Ignore
    }
    this.inputs.delete(peerId);
  }

  removeNeighbor(peerId: string) {
    this.removeNeighborInput(peerId);

    // Also remove cross-gains from other inputs pointing to this output
    for (const inputEntry of this.inputs.values()) {
      const g = inputEntry.crossGains.get(peerId);
      if (g) {
        try {
          g.disconnect();
        } catch {
          // Ignore
        }
        inputEntry.crossGains.delete(peerId);
      }
    }

    const out = this.outputs.get(peerId);
    if (out) {
      try {
        out.localLinkGain.disconnect();
        out.dest.stream.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore
      }
      this.outputs.delete(peerId);
    }
  }

  destroy() {
    window.removeEventListener("pointerdown", this.resume);
    window.removeEventListener("keydown", this.resume);
    for (const peerId of Array.from(this.outputs.keys())) {
      this.removeNeighbor(peerId);
    }
    for (const peerId of Array.from(this.inputs.keys())) {
      this.removeNeighborInput(peerId);
    }
    try {
      if (this.fallbackSpeakerEl) {
        this.fallbackSpeakerEl.pause();
        this.fallbackSpeakerEl.srcObject = null;
      }
      this.fallbackSpeakerDest?.disconnect();
      this.localSource?.disconnect();
      this.localGain.disconnect();
      this.speakerGain.disconnect();
      void this.ctx.close();
    } catch {
      // Ignore
    }
  }
}
