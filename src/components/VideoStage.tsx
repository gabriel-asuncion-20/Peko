"use client";

import React, { useEffect, useRef, useState } from "react";

interface StreamVideoProps {
  stream: MediaStream | null;
  mirror?: boolean;
  fit?: "contain" | "cover";
  className?: string;
}

export function StreamVideo({
  stream,
  mirror = false,
  fit = "contain",
  className = "",
}: StreamVideoProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    if (stream) {
      el.play().catch(() => {
        // Autoplay muted always succeeds or retries on interaction
      });
    }
  }, [stream]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted
      className={`w-full h-full ${
        fit === "cover" ? "object-cover" : "object-contain"
      } ${mirror ? "-scale-x-100" : ""} select-none pointer-events-none ${className}`}
    />
  );
}

interface StreamAudioProps {
  stream: MediaStream | null;
  volumePct?: number;
  sinkId?: string;
}

type SinkableCtx = AudioContext & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

type SinkableEl = HTMLAudioElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export function StreamAudio({
  stream,
  volumePct = 100,
  sinkId = "default",
}: StreamAudioProps) {
  const audioRef = useRef<SinkableEl | null>(null);
  const ctxRef = useRef<SinkableCtx | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const usingWebAudioRef = useRef<boolean>(false);
  const volumeRef = useRef<number>(volumePct);
  const sinkRef = useRef<string>(sinkId);
  volumeRef.current = volumePct;
  sinkRef.current = sinkId;

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;

    if (!stream || stream.getAudioTracks().length === 0) {
      el.srcObject = null;
      return;
    }

    el.srcObject = stream;

    let source: MediaStreamAudioSourceNode | null = null;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      if (!ctxRef.current || ctxRef.current.state === "closed") {
        ctxRef.current = new AudioCtx({
          latencyHint: "interactive",
        }) as SinkableCtx;
      }
      const ctx = ctxRef.current;
      if (ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }
      if (typeof ctx.setSinkId === "function") {
        const targetSink = sinkRef.current === "default" ? "" : sinkRef.current;
        ctx.setSinkId(targetSink).catch(() => {});
      }
      const gain = ctx.createGain();
      gain.gain.value = Math.max(0, Math.min(2, volumeRef.current / 100));
      source = ctx.createMediaStreamSource(stream);
      source.connect(gain);
      gain.connect(ctx.destination);
      gainRef.current = gain;
      usingWebAudioRef.current = true;
      el.muted = true;
    } catch {
      usingWebAudioRef.current = false;
      el.muted = false;
      el.volume = Math.max(0, Math.min(1, volumeRef.current / 100));
      if (typeof el.setSinkId === "function") {
        const targetSink = sinkRef.current === "default" ? "" : sinkRef.current;
        el.setSinkId(targetSink).catch(() => {});
      }
    }

    el.play().catch(() => {});

    const resumeCtx = () => {
      if (ctxRef.current && ctxRef.current.state === "suspended") {
        ctxRef.current.resume().catch(() => {});
      }
    };
    window.addEventListener("pointerdown", resumeCtx);
    window.addEventListener("keydown", resumeCtx);

    return () => {
      window.removeEventListener("pointerdown", resumeCtx);
      window.removeEventListener("keydown", resumeCtx);
      try {
        source?.disconnect();
        gainRef.current?.disconnect();
      } catch {
        // Ignore
      }
      gainRef.current = null;
    };
  }, [stream]);

  useEffect(() => {
    const clamped = Math.max(0, Math.min(2, volumePct / 100));
    if (usingWebAudioRef.current && gainRef.current && ctxRef.current) {
      if (ctxRef.current.state === "suspended") {
        ctxRef.current.resume().catch(() => {});
      }
      gainRef.current.gain.setTargetAtTime(
        clamped,
        ctxRef.current.currentTime,
        0.015
      );
    } else if (audioRef.current) {
      audioRef.current.muted = volumePct <= 0;
      audioRef.current.volume = Math.max(0, Math.min(1, clamped));
    }
  }, [volumePct]);

  useEffect(() => {
    const targetSink = sinkId === "default" ? "" : sinkId;
    if (
      usingWebAudioRef.current &&
      ctxRef.current &&
      typeof ctxRef.current.setSinkId === "function"
    ) {
      ctxRef.current.setSinkId(targetSink).catch(() => {});
    } else if (
      audioRef.current &&
      typeof audioRef.current.setSinkId === "function"
    ) {
      audioRef.current.setSinkId(targetSink).catch(() => {});
    }
  }, [sinkId]);

  useEffect(() => {
    return () => {
      try {
        void ctxRef.current?.close();
      } catch {
        // Ignore
      }
    };
  }, []);

  return <audio ref={audioRef} autoPlay playsInline className="hidden" />;
}

interface PinchZoomStageProps {
  children: React.ReactNode;
  onTapStage?: () => void;
  enableZoom?: boolean;
}

/**
 * Supports 2-finger pinch-to-zoom + 1-finger pan when zoomed + double-tap reset on touch screens,
 * while passing clean single taps to `onTapStage`.
 */
export function PinchZoomStage({
  children,
  onTapStage,
  enableZoom = true,
}: PinchZoomStageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });

  const gestureRef = useRef<{
    initialDistance: number | null;
    initialScale: number;
    panStartX: number;
    panStartY: number;
    startOffsetX: number;
    startOffsetY: number;
    moved: boolean;
    lastTapAt: number;
  }>({
    initialDistance: null,
    initialScale: 1,
    panStartX: 0,
    panStartY: 0,
    startOffsetX: 0,
    startOffsetY: 0,
    moved: false,
    lastTapAt: 0,
  });

  useEffect(() => {
    if (!enableZoom) {
      setScale(1);
      setOffset({ x: 0, y: 0 });
    }
  }, [enableZoom]);

  const clampOffset = (x: number, y: number, s: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || s <= 1) return { x: 0, y: 0 };
    const maxX = ((s - 1) * rect.width) / 2;
    const maxY = ((s - 1) * rect.height) / 2;
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  };

  const getDistance = (t1: React.Touch, t2: React.Touch) =>
    Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!enableZoom) return;
    if (e.touches.length === 2) {
      gestureRef.current.initialDistance = getDistance(
        e.touches[0],
        e.touches[1]
      );
      gestureRef.current.initialScale = scale;
      gestureRef.current.moved = true;
    } else if (e.touches.length === 1) {
      gestureRef.current.panStartX = e.touches[0].clientX;
      gestureRef.current.panStartY = e.touches[0].clientY;
      gestureRef.current.startOffsetX = offset.x;
      gestureRef.current.startOffsetY = offset.y;
      gestureRef.current.moved = false;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (!enableZoom) return;
    if (e.touches.length === 2 && gestureRef.current.initialDistance) {
      const dist = getDistance(e.touches[0], e.touches[1]);
      const nextScale = Math.max(
        1,
        Math.min(
          3.5,
          gestureRef.current.initialScale *
            (dist / gestureRef.current.initialDistance)
        )
      );
      setScale(nextScale);
      setOffset((prev) => clampOffset(prev.x, prev.y, nextScale));
      gestureRef.current.moved = true;
    } else if (e.touches.length === 1 && scale > 1.02) {
      const dx = e.touches[0].clientX - gestureRef.current.panStartX;
      const dy = e.touches[0].clientY - gestureRef.current.panStartY;
      if (Math.abs(dx) > 5 || Math.abs(dy) > 5) {
        gestureRef.current.moved = true;
      }
      setOffset(
        clampOffset(
          gestureRef.current.startOffsetX + dx,
          gestureRef.current.startOffsetY + dy,
          scale
        )
      );
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length < 2) {
      gestureRef.current.initialDistance = null;
    }
    if (e.touches.length === 0 && !gestureRef.current.moved) {
      const now = Date.now();
      if (enableZoom && now - gestureRef.current.lastTapAt < 280) {
        // Double-tap toggles 1x <-> 2x zoom
        if (scale > 1.05) {
          setScale(1);
          setOffset({ x: 0, y: 0 });
        } else {
          setScale(2);
          setOffset({ x: 0, y: 0 });
        }
        gestureRef.current.lastTapAt = 0;
        return;
      }
      gestureRef.current.lastTapAt = now;
    }
  };

  return (
    <div
      ref={containerRef}
      onClick={() => {
        if (!gestureRef.current.moved) {
          onTapStage?.();
        }
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      style={{ touchAction: enableZoom ? "none" : "manipulation" }}
      className="relative w-full h-full overflow-hidden flex items-center justify-center"
    >
      <div
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
          transformOrigin: "center center",
        }}
        className="w-full h-full flex items-center justify-center transition-transform duration-75"
      >
        {children}
      </div>

      {scale > 1.05 && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setScale(1);
            setOffset({ x: 0, y: 0 });
          }}
          className="absolute top-3 left-3 z-20 px-2.5 py-1 rounded-full border border-zinc-700 bg-[#141820]/90 text-xs text-zinc-200 flex items-center gap-1.5 shadow cursor-pointer"
        >
          <i className="bi bi-zoom-out" />
          <span>{scale.toFixed(1)}x</span>
        </button>
      )}
    </div>
  );
}
