"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DataConnection, MediaConnection, Peer } from "peerjs";
import UserAvatar from "./UserAvatar";
import { PinchZoomStage, StreamAudio, StreamVideo } from "./VideoStage";
import {
  createVoiceProcessor,
  VoiceProcessorController,
} from "@/utils/voiceProcessor";
import {
  ActiveSession,
  DataPacket,
  generateMesaCode,
  getHostPeerId,
  PeerProfile,
} from "@/types/peko";

interface CallRoomProps {
  session: ActiveSession;
  onExit: (errorMessage?: string) => void;
}

type StreamSlotId = "screen" | "me" | "remote";
type PipCorner = "br" | "bl" | "tl" | "tr";
type ScreenQualityId = "720p24" | "720p30" | "1080p24" | "1080p30";

interface ScreenQualityPreset {
  id: ScreenQualityId;
  label: string;
  width: number;
  height: number;
  fps: number;
  maxBitrate: number;
}

const SCREEN_QUALITY_PRESETS: ScreenQualityPreset[] = [
  {
    id: "720p24",
    label: "720p 24 fps",
    width: 1280,
    height: 720,
    fps: 24,
    maxBitrate: 3_000_000,
  },
  {
    id: "720p30",
    label: "720p 30 fps",
    width: 1280,
    height: 720,
    fps: 30,
    maxBitrate: 4_200_000,
  },
  {
    id: "1080p24",
    label: "1080p 24 fps",
    width: 1920,
    height: 1080,
    fps: 24,
    maxBitrate: 5_000_000,
  },
  {
    id: "1080p30",
    label: "1080p 30 fps",
    width: 1920,
    height: 1080,
    fps: 30,
    maxBitrate: 6_800_000,
  },
];

const STORAGE_QUALITY_KEY = "peko_screen_quality_v1";
const STORAGE_NOISE_GATE_KEY = "peko_noise_gate_v1";

function getQualityPreset(id: ScreenQualityId): ScreenQualityPreset {
  return (
    SCREEN_QUALITY_PRESETS.find((p) => p.id === id) || SCREEN_QUALITY_PRESETS[3]
  );
}

async function applyTrackQualityConstraints(
  videoTrack: MediaStreamTrack,
  preset: ScreenQualityPreset
) {
  try {
    // "motion" prevents Chromium's screenshare mode from throttling 1080p window capture down to ~23fps
    if ("contentHint" in videoTrack) {
      videoTrack.contentHint = "motion";
    }
    await videoTrack.applyConstraints({
      width: { ideal: preset.width, max: preset.width },
      height: { ideal: preset.height, max: preset.height },
      frameRate: { ideal: preset.fps, max: preset.fps },
    });
  } catch {
    // Fallback if OS/window source ignores strict max dimensions
    try {
      await videoTrack.applyConstraints({
        frameRate: { ideal: preset.fps, max: preset.fps },
      });
    } catch {
      // Ignore
    }
  }
}

async function tuneScreenSenderParameters(
  pc: RTCPeerConnection | undefined | null,
  preset: ScreenQualityPreset
) {
  if (!pc) return;
  const senders = pc.getSenders();
  for (const sender of senders) {
    if (sender.track?.kind === "video") {
      try {
        const params = sender.getParameters() as RTCRtpSendParameters & {
          degradationPreference?:
            | "maintain-framerate"
            | "maintain-resolution"
            | "balanced";
        };
        params.degradationPreference = "maintain-framerate";
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = preset.maxBitrate;
        params.encodings[0].maxFramerate = preset.fps;
        params.encodings[0].scaleResolutionDownBy = 1;
        await sender.setParameters(params);
      } catch {
        // Ignore if browser restricts mid-state setParameters
      }
    } else if (sender.track?.kind === "audio") {
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        params.encodings[0].maxBitrate = 160_000;
        await sender.setParameters(params);
      } catch {
        // Ignore
      }
    }
  }
}

function createBlankVideoTrack(): MediaStreamTrack {
  const canvas = document.createElement("canvas");
  canvas.width = 4;
  canvas.height = 4;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#0b0d11";
    ctx.fillRect(0, 0, 4, 4);
  }
  const stream = canvas.captureStream(1);
  const track = stream.getVideoTracks()[0];
  track.enabled = false;
  return track;
}

function createSilentAudioTrack(): {
  track: MediaStreamTrack;
  cleanup: () => void;
} {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext })
      .webkitAudioContext;
  const ctx = new AudioCtx();
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  gain.gain.value = 0;
  const dst = ctx.createMediaStreamDestination();
  oscillator.connect(gain);
  gain.connect(dst);
  oscillator.start();
  const track = dst.stream.getAudioTracks()[0];
  track.enabled = false;
  return {
    track,
    cleanup: () => {
      try {
        oscillator.stop();
        ctx.close();
      } catch {
        // Ignore
      }
    },
  };
}

function attachScreenQualityEnforcement(
  pc: RTCPeerConnection | undefined | null,
  getCurrentPreset: () => ScreenQualityPreset
) {
  if (!pc) return;
  const enforce = () => {
    void tuneScreenSenderParameters(pc, getCurrentPreset());
  };
  enforce();
  pc.addEventListener("signalingstatechange", () => {
    if (pc.signalingState === "stable") enforce();
  });
  pc.addEventListener("connectionstatechange", () => {
    if (pc.connectionState === "connected") enforce();
  });
}

function buildIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
  ];

  const turnUrl = process.env.NEXT_PUBLIC_TURN_URL;
  const username = process.env.NEXT_PUBLIC_TURN_USERNAME;
  const credential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL;
  if (turnUrl) {
    servers.push({
      urls: turnUrl.split(",").map((u) => u.trim()),
      ...(username ? { username } : {}),
      ...(credential ? { credential } : {}),
    });
  }
  return servers;
}

export default function CallRoom({ session, onExit }: CallRoomProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Dynamic Mesa code (in case host retries on rare collision)
  const [mesaCode, setMesaCode] = useState(session.mesaCode);
  const mesaCodeRef = useRef(session.mesaCode);
  const roleRef = useRef<"host" | "guest">(session.role);
  const promoteToHostRef = useRef<(() => void) | null>(null);
  const takeoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Device & Responsive state
  const [isTouchDevice, setIsTouchDevice] = useState(false);
  const [isPortraitMobile, setIsPortraitMobile] = useState(false);
  const [isLandscapeCompact, setIsLandscapeCompact] = useState(false);
  const [canShareScreen, setCanShareScreen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Controls & Overlays state
  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [touchUsersVisible, setTouchUsersVisible] = useState(false);
  const touchUsersTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Media permissions & local status
  const [requestingPerms, setRequestingPerms] = useState(true);
  const [micOn, setMicOn] = useState(false);
  const [noiseGateOn, setNoiseGateOn] = useState(true);
  const noiseGateRef = useRef<boolean>(true);
  const [camOn, setCamOn] = useState(false);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const [myScreenOn, setMyScreenOn] = useState(false);
  const [screenQuality, setScreenQuality] =
    useState<ScreenQualityId>("1080p30");
  const screenQualityRef = useRef<ScreenQualityId>("1080p30");
  const [mySpeaking, setMySpeaking] = useState(false);

  // Streams
  const [localCamStream, setLocalCamStream] = useState<MediaStream | null>(null);
  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(
    null
  );
  const [remoteMediaStream, setRemoteMediaStream] =
    useState<MediaStream | null>(null);
  const [remoteScreenStream, setRemoteScreenStream] =
    useState<MediaStream | null>(null);

  // Remote peer profile
  const [remoteConnected, setRemoteConnected] = useState(false);
  const [remoteProfile, setRemoteProfile] = useState<PeerProfile>({
    name: "Conectando...",
    avatar: null,
    micOn: false,
    camOn: false,
    screenOn: false,
    speaking: false,
  });

  // Swap slots, Expanded Regular Camera & Mobile Fullscreen PiP controls
  const [expandedCam, setExpandedCam] = useState<"me" | "remote" | null>(null);
  const [mainSlot, setMainSlot] = useState<StreamSlotId>("screen");
  const [miniSlots, setMiniSlots] = useState<StreamSlotId[]>([]);
  const [pipCorner, setPipCorner] = useState<PipCorner>("br");
  const [pipMinimized, setPipMinimized] = useState(false);
  const pipDragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, moved: false });
  const [pipDragDelta, setPipDragDelta] = useState({ x: 0, y: 0 });

  // WebRTC / PeerJS refs
  const peerRef = useRef<Peer | null>(null);
  const dataConnRef = useRef<DataConnection | null>(null);
  const mediaCallRef = useRef<MediaConnection | null>(null);
  const screenCallRef = useRef<MediaConnection | null>(null);
  const remotePeerIdRef = useRef<string | null>(null);

  const outboundStreamRef = useRef<MediaStream | null>(null);
  const voiceProcRef = useRef<VoiceProcessorController | null>(null);
  const realVideoTrackRef = useRef<MediaStreamTrack | null>(null);
  const blankVideoTrackRef = useRef<MediaStreamTrack | null>(null);
  const localScreenStreamRef = useRef<MediaStream | null>(null);
  const silentAudioCleanupRef = useRef<(() => void) | null>(null);
  const exitingRef = useRef(false);

  // Keep latest myProfile in ref for instant sync on newly opened connections
  const myProfileRef = useRef<PeerProfile>({
    name: session.userName,
    avatar: session.avatar,
    micOn: false,
    camOn: false,
    screenOn: false,
    speaking: false,
  });

  const sendPacket = useCallback((packet: DataPacket) => {
    const conn = dataConnRef.current;
    if (conn && conn.open) {
      try {
        conn.send(packet);
      } catch {
        // Ignore transient send errors
      }
    }
  }, []);

  const syncMyProfile = useCallback(
    (patch: Partial<PeerProfile>) => {
      myProfileRef.current = { ...myProfileRef.current, ...patch };
      sendPacket({ type: "profile", payload: myProfileRef.current });
    },
    [sendPacket]
  );

  // Detect screen size, orientation, touch capabilities, and screen share support
  useEffect(() => {
    const updateEnv = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const touch =
        window.matchMedia("(hover: none), (pointer: coarse)").matches ||
        navigator.maxTouchPoints > 0;
      setIsTouchDevice(touch);
      setIsPortraitMobile(w < 768 && h > w);
      setIsLandscapeCompact((touch || h < 540) && w >= h);

      const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      const hasDisplayMedia =
        typeof navigator.mediaDevices?.getDisplayMedia === "function" && !isIOS;
      setCanShareScreen(hasDisplayMedia);
    };

    const onFsChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
      updateEnv();
    };

    updateEnv();
    try {
      const savedQ = localStorage.getItem(
        STORAGE_QUALITY_KEY
      ) as ScreenQualityId | null;
      if (savedQ && SCREEN_QUALITY_PRESETS.some((p) => p.id === savedQ)) {
        setScreenQuality(savedQ);
        screenQualityRef.current = savedQ;
      }
      const savedGate = localStorage.getItem(STORAGE_NOISE_GATE_KEY);
      if (savedGate === "0" || savedGate === "1") {
        const enabled = savedGate === "1";
        setNoiseGateOn(enabled);
        noiseGateRef.current = enabled;
      }
    } catch {
      // Ignore storage access errors
    }
    window.addEventListener("resize", updateEnv);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => {
      window.removeEventListener("resize", updateEnv);
      document.removeEventListener("fullscreenchange", onFsChange);
    };
  }, []);

  // Sync speaking indicator driven directly by the Voice Gate processor
  const handleSpeakingState = useCallback(
    (speaking: boolean) => {
      setMySpeaking(speaking);
      if (myProfileRef.current.speaking !== speaking) {
        myProfileRef.current.speaking = speaking;
        sendPacket({ type: "speaking", speaking });
      }
    },
    [sendPacket]
  );

  // Replace video or audio track on active RTCPeerConnection
  const replaceOutgoingTrack = useCallback(
    async (kind: "audio" | "video", newTrack: MediaStreamTrack) => {
      const outbound = outboundStreamRef.current;
      if (outbound) {
        const existing =
          kind === "audio"
            ? outbound.getAudioTracks()
            : outbound.getVideoTracks();
        existing.forEach((t) => outbound.removeTrack(t));
        outbound.addTrack(newTrack);
      }

      const pc = mediaCallRef.current?.peerConnection;
      if (pc) {
        const sender = pc
          .getSenders()
          .find((s) => s.track && s.track.kind === kind);
        if (sender) {
          try {
            await sender.replaceTrack(newTrack);
          } catch {
            // Ignore replace errors
          }
        }
      }
    },
    []
  );

  // Stop local screen sharing cleanly
  const stopScreenShare = useCallback(() => {
    const stream = localScreenStreamRef.current;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      localScreenStreamRef.current = null;
    }
    if (screenCallRef.current) {
      try {
        screenCallRef.current.close();
      } catch {
        // Ignore
      }
      screenCallRef.current = null;
    }
    setLocalScreenStream(null);
    setMyScreenOn(false);
    syncMyProfile({ screenOn: false });
    sendPacket({ type: "screen-stopped" });
  }, [sendPacket, syncMyProfile]);

  // Wire up an active DataConnection (host or guest)
  const setupDataConnection = useCallback(
    (conn: DataConnection) => {
      dataConnRef.current = conn;
      remotePeerIdRef.current = conn.peer;

      const handleOpen = () => {
        setRemoteConnected(true);
        conn.send({ type: "profile", payload: myProfileRef.current });

        // If we are already sharing our screen when the partner joins, push screen call immediately
        if (localScreenStreamRef.current && peerRef.current) {
          const sc = peerRef.current.call(
            conn.peer,
            localScreenStreamRef.current,
            { metadata: { kind: "screen" } }
          );
          screenCallRef.current = sc;
          attachScreenQualityEnforcement(sc.peerConnection, () =>
            getQualityPreset(screenQualityRef.current)
          );
        }
      };

      if (conn.open) {
        handleOpen();
      } else {
        conn.on("open", handleOpen);
      }

      const cleanupPartnerState = () => {
        dataConnRef.current = null;
        remotePeerIdRef.current = null;
        if (mediaCallRef.current) {
          try {
            mediaCallRef.current.close();
          } catch {
            // Ignore
          }
          mediaCallRef.current = null;
        }
        setRemoteConnected(false);
        setRemoteMediaStream(null);
        setRemoteScreenStream(null);
        setRemoteProfile({
          name: "Esperando...",
          avatar: null,
          micOn: false,
          camOn: false,
          screenOn: false,
          speaking: false,
        });

        // If we were the guest and the host left, automatically inherit Host role so # Mesa stays alive!
        if (roleRef.current === "guest" && !exitingRef.current) {
          promoteToHostRef.current?.();
        }
      };

      conn.on("data", (raw) => {
        const pkt = raw as DataPacket;
        if (!pkt || typeof pkt !== "object") return;

        if (pkt.type === "profile") {
          setRemoteProfile(pkt.payload);
          if (!pkt.payload.screenOn) {
            setRemoteScreenStream(null);
          }
        } else if (pkt.type === "speaking") {
          setRemoteProfile((prev) => ({ ...prev, speaking: pkt.speaking }));
        } else if (pkt.type === "screen-stopped") {
          setRemoteScreenStream(null);
          setRemoteProfile((prev) => ({ ...prev, screenOn: false }));
        } else if (pkt.type === "room-full") {
          if (!exitingRef.current) {
            exitingRef.current = true;
            onExit("El número de mesa es inválido");
          }
        } else if (pkt.type === "leave") {
          if (dataConnRef.current === conn) {
            cleanupPartnerState();
          }
        }
      });

      const handleDisconnect = () => {
        if (dataConnRef.current === conn) {
          cleanupPartnerState();
        }
      };

      conn.on("close", handleDisconnect);
      conn.on("error", handleDisconnect);
    },
    [onExit]
  );

  // Wire up an active MediaConnection for voice + camera
  const setupMediaCall = useCallback((call: MediaConnection) => {
    mediaCallRef.current = call;
    call.on("stream", (stream) => {
      setRemoteMediaStream(stream);
    });
    call.on("close", () => {
      if (mediaCallRef.current === call) {
        setRemoteMediaStream(null);
      }
    });
  }, []);

  // Main Initialization: Request Mic+Cam Permissions, then connect PeerJS
  useEffect(() => {
    let cancelled = false;

    const init = async () => {
      setRequestingPerms(true);

      const blankVideo = createBlankVideoTrack();
      blankVideoTrackRef.current = blankVideo;

      let acquiredAudioTrack: MediaStreamTrack | null = null;

      // 1) Request BOTH microphone and camera permissions as requested by user
      try {
        const bothStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            facingMode: "user",
          },
        });
        acquiredAudioTrack = bothStream.getAudioTracks()[0] || null;
        // Stop initial camera track right after permission check so webcam LED starts OFF until user turns Cam ON
        bothStream.getVideoTracks().forEach((vt) => vt.stop());
      } catch {
        // Fallback: try audio-only (e.g., desktop PC with no webcam connected)
        try {
          const audioOnly = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: true,
              autoGainControl: true,
            },
            video: false,
          });
          acquiredAudioTrack = audioOnly.getAudioTracks()[0] || null;
        } catch {
          acquiredAudioTrack = null;
        }
      }

      if (cancelled) {
        acquiredAudioTrack?.stop();
        blankVideo.stop();
        return;
      }

      let audioTrackForPeer: MediaStreamTrack;
      if (acquiredAudioTrack) {
        acquiredAudioTrack.enabled = true;
        const processor = await createVoiceProcessor(
          acquiredAudioTrack,
          noiseGateRef.current,
          handleSpeakingState
        );
        if (cancelled) {
          processor.destroy();
          blankVideo.stop();
          return;
        }
        voiceProcRef.current = processor;
        audioTrackForPeer = processor.outputTrack;
        setMicOn(true);
        myProfileRef.current.micOn = true;
      } else {
        const silent = createSilentAudioTrack();
        silentAudioCleanupRef.current = silent.cleanup;
        audioTrackForPeer = silent.track;
        setMicOn(false);
        myProfileRef.current.micOn = false;
      }

      const outbound = new MediaStream([audioTrackForPeer, blankVideo]);
      outboundStreamRef.current = outbound;
      setRequestingPerms(false);

      // 2) Initialize PeerJS connection
      const { Peer } = await import("peerjs");
      if (cancelled) return;

      const startPeer = (
        codeToUse: string,
        mode: "initial-host" | "guest" | "takeover-host",
        takeoverAttempt = 0
      ) => {
        if (cancelled || exitingRef.current) return;

        const isHostMode = mode === "initial-host" || mode === "takeover-host";
        roleRef.current = isHostMode ? "host" : "guest";

        const peerId = isHostMode ? getHostPeerId(codeToUse) : undefined;
        const peer = peerId
          ? new Peer(peerId, {
              debug: 0,
              config: { iceServers: buildIceServers() },
            })
          : new Peer({
              debug: 0,
              config: { iceServers: buildIceServers() },
            });

        peerRef.current = peer;

        peer.on("error", (err: { type?: string }) => {
          if (cancelled || exitingRef.current || peerRef.current !== peer) {
            return;
          }
          if (mode === "initial-host" && err.type === "unavailable-id") {
            // Ultra-rare 4-digit collision on brand-new mesa creation -> pick a fresh code
            try {
              peer.destroy();
            } catch {
              // Ignore
            }
            const nextCode = generateMesaCode();
            mesaCodeRef.current = nextCode;
            setMesaCode(nextCode);
            startPeer(nextCode, "initial-host");
            return;
          }
          if (mode === "takeover-host" && err.type === "unavailable-id") {
            // Departing host's old socket is still releasing on PeerJS Cloud -> retry same mesaCode!
            try {
              peer.destroy();
            } catch {
              // Ignore
            }
            if (takeoverAttempt < 16) {
              if (takeoverTimerRef.current) {
                clearTimeout(takeoverTimerRef.current);
              }
              takeoverTimerRef.current = setTimeout(() => {
                startPeer(codeToUse, "takeover-host", takeoverAttempt + 1);
              }, 500);
            }
            return;
          }
          if (
            mode === "guest" &&
            err.type === "peer-unavailable" &&
            !remotePeerIdRef.current
          ) {
            exitingRef.current = true;
            onExit("El número de mesa es inválido");
          }
        });

        peer.on("connection", (incomingConn) => {
          const meta = incomingConn.metadata as { probe?: boolean } | undefined;
          if (meta?.probe) {
            incomingConn.on("open", () => {
              if (dataConnRef.current && dataConnRef.current.open) {
                incomingConn.send({ type: "room-full" });
              }
            });
            return;
          }

          // Reject 3rd participant cleanly since Peko is 1-on-1
          if (dataConnRef.current && dataConnRef.current.open) {
            incomingConn.on("open", () => {
              incomingConn.send({ type: "room-full" });
              setTimeout(() => incomingConn.close(), 250);
            });
            return;
          }

          setupDataConnection(incomingConn);
        });

        peer.on("call", (incomingCall) => {
          const meta = incomingCall.metadata as { kind?: string } | undefined;
          if (meta?.kind === "screen") {
            incomingCall.on("stream", (sStream) => {
              setRemoteScreenStream(sStream);
              setRemoteProfile((prev) => ({ ...prev, screenOn: true }));
            });
            incomingCall.on("close", () => {
              setRemoteScreenStream(null);
            });
            incomingCall.answer();
            return;
          }

          setupMediaCall(incomingCall);
          if (outboundStreamRef.current) {
            incomingCall.answer(outboundStreamRef.current);
          } else {
            incomingCall.answer();
          }
        });

        peer.on("open", () => {
          if (cancelled || peerRef.current !== peer) return;
          if (mode === "guest") {
            const hostPeerId = getHostPeerId(codeToUse);
            const dConn = peer.connect(hostPeerId, { reliable: true });
            setupDataConnection(dConn);

            if (outboundStreamRef.current) {
              const mCall = peer.call(hostPeerId, outboundStreamRef.current, {
                metadata: { kind: "media" },
              });
              setupMediaCall(mCall);
            }
          }
        });
      };

      promoteToHostRef.current = () => {
        if (cancelled || exitingRef.current) return;
        roleRef.current = "host";
        const oldPeer = peerRef.current;
        peerRef.current = null;
        try {
          oldPeer?.destroy();
        } catch {
          // Ignore
        }
        startPeer(mesaCodeRef.current, "takeover-host", 0);
      };

      startPeer(
        session.mesaCode,
        session.role === "host" ? "initial-host" : "guest"
      );
    };

    const handleBeforeUnload = () => {
      exitingRef.current = true;
      sendPacket({ type: "leave" });
      try {
        peerRef.current?.destroy();
      } catch {
        // Ignore
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);

    init();

    return () => {
      cancelled = true;
      window.removeEventListener("beforeunload", handleBeforeUnload);
      if (takeoverTimerRef.current) clearTimeout(takeoverTimerRef.current);
      sendPacket({ type: "leave" });
      voiceProcRef.current?.destroy();
      silentAudioCleanupRef.current?.();
      realVideoTrackRef.current?.stop();
      blankVideoTrackRef.current?.stop();
      localScreenStreamRef.current?.getTracks().forEach((t) => t.stop());
      try {
        peerRef.current?.destroy();
      } catch {
        // Ignore
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Toggle Microphone
  const handleToggleMic = async () => {
    if (voiceProcRef.current) {
      const next = !micOn;
      voiceProcRef.current.setMicEnabled(next);
      setMicOn(next);
      if (!next) setMySpeaking(false);
      syncMyProfile({ micOn: next, ...(next ? {} : { speaking: false }) });
      return;
    }

    // Try acquiring mic if previously unavailable/blocked
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const track = s.getAudioTracks()[0];
      if (track) {
        const processor = await createVoiceProcessor(
          track,
          noiseGateRef.current,
          handleSpeakingState
        );
        voiceProcRef.current = processor;
        await replaceOutgoingTrack("audio", processor.outputTrack);
        setMicOn(true);
        syncMyProfile({ micOn: true });
      }
    } catch {
      // Permission denied by user in browser settings
    }
  };

  // Toggle Discord-style Noise Suppression + Voice Activation Gate
  const handleToggleNoiseGate = () => {
    const next = !noiseGateOn;
    setNoiseGateOn(next);
    noiseGateRef.current = next;
    voiceProcRef.current?.setNoiseGateEnabled(next);
    try {
      localStorage.setItem(STORAGE_NOISE_GATE_KEY, next ? "1" : "0");
    } catch {
      // Ignore
    }
  };

  // Toggle Camera
  const handleToggleCam = async (overrideFacing?: "user" | "environment") => {
    const targetFacing = overrideFacing || facingMode;
    const turningOn = overrideFacing ? true : !camOn;

    if (!turningOn) {
      if (realVideoTrackRef.current) {
        realVideoTrackRef.current.stop();
        realVideoTrackRef.current = null;
      }
      setLocalCamStream(null);
      if (blankVideoTrackRef.current) {
        await replaceOutgoingTrack("video", blankVideoTrackRef.current);
      }
      setCamOn(false);
      syncMyProfile({ camOn: false });
      return;
    }

    try {
      if (realVideoTrackRef.current) {
        realVideoTrackRef.current.stop();
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          facingMode: targetFacing,
        },
        audio: false,
      });
      const vTrack = stream.getVideoTracks()[0];
      if (vTrack) {
        realVideoTrackRef.current = vTrack;
        vTrack.onended = () => {
          setLocalCamStream(null);
          setCamOn(false);
          syncMyProfile({ camOn: false });
        };
        setLocalCamStream(new MediaStream([vTrack]));
        await replaceOutgoingTrack("video", vTrack);
        setCamOn(true);
        setPipMinimized(false);
        syncMyProfile({ camOn: true });
      }
    } catch {
      // No camera or permission denied
    }
  };

  const handleFlipMobileCamera = async () => {
    const nextFacing = facingMode === "user" ? "environment" : "user";
    setFacingMode(nextFacing);
    if (camOn) {
      await handleToggleCam(nextFacing);
    }
  };

  // Change Screen Quality (works before sharing AND live mid-stream!)
  const handleChangeScreenQuality = async (nextId: ScreenQualityId) => {
    setScreenQuality(nextId);
    screenQualityRef.current = nextId;
    try {
      localStorage.setItem(STORAGE_QUALITY_KEY, nextId);
    } catch {
      // Ignore
    }

    const preset = getQualityPreset(nextId);
    const activeStream = localScreenStreamRef.current;
    if (activeStream) {
      const vTrack = activeStream.getVideoTracks()[0];
      if (vTrack) {
        await applyTrackQualityConstraints(vTrack, preset);
      }
    }
    if (screenCallRef.current?.peerConnection) {
      await tuneScreenSenderParameters(
        screenCallRef.current.peerConnection,
        preset
      );
    }
  };

  // Toggle Screen Share (PC)
  const handleToggleScreenShare = async () => {
    if (myScreenOn) {
      stopScreenShare();
      return;
    }

    const preset = getQualityPreset(screenQualityRef.current);

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: preset.width, max: preset.width },
          height: { ideal: preset.height, max: preset.height },
          frameRate: { ideal: preset.fps, max: preset.fps },
        },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });

      const vTrack = displayStream.getVideoTracks()[0];
      if (vTrack) {
        await applyTrackQualityConstraints(vTrack, preset);
        vTrack.onended = () => {
          stopScreenShare();
        };
      }

      localScreenStreamRef.current = displayStream;
      setLocalScreenStream(displayStream);
      setMyScreenOn(true);
      syncMyProfile({ screenOn: true });

      if (peerRef.current && remotePeerIdRef.current) {
        if (screenCallRef.current) {
          try {
            screenCallRef.current.close();
          } catch {
            // Ignore
          }
        }
        const sc = peerRef.current.call(remotePeerIdRef.current, displayStream, {
          metadata: { kind: "screen" },
        });
        screenCallRef.current = sc;
        attachScreenQualityEnforcement(sc.peerConnection, () =>
          getQualityPreset(screenQualityRef.current)
        );
      }
    } catch {
      // User cancelled screen picker
    }
  };

  // Toggle Browser Fullscreen
  const handleToggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await rootRef.current?.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore on browsers where fullscreen API is restricted
    }
  };

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handleCopyMesa = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(mesaCode);
      } else {
        const ta = document.createElement("textarea");
        ta.value = mesaCode;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedCode(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedCode(false), 2200);
    } catch {
      // Ignore
    }
  };

  const handleLeave = () => {
    exitingRef.current = true;
    sendPacket({ type: "leave" });
    onExit();
  };

  // Touch tap on screen reveals bottom user icons for 3s (YouTube style)
  const triggerTouchUsersReveal = useCallback(() => {
    if (menuOpen) {
      setMenuOpen(false);
      return;
    }
    if (touchUsersVisible) {
      setTouchUsersVisible(false);
      if (touchUsersTimerRef.current) clearTimeout(touchUsersTimerRef.current);
      return;
    }
    setTouchUsersVisible(true);
    if (touchUsersTimerRef.current) clearTimeout(touchUsersTimerRef.current);
    touchUsersTimerRef.current = setTimeout(() => {
      setTouchUsersVisible(false);
    }, 3000);
  }, [menuOpen, touchUsersVisible]);

  // Determine active screen share stream (prefer remote screen if partner is sharing, else local screen)
  const activeScreenStream = remoteScreenStream || localScreenStream;
  const anyScreenOn = !!(
    activeScreenStream &&
    (myScreenOn || (remoteConnected && remoteProfile.screenOn))
  );

  // Determine available visual tiles when screen share is active
  const availableScreenModeIds = useMemo<StreamSlotId[]>(() => {
    if (!anyScreenOn) return [];
    const list: StreamSlotId[] = ["screen"];
    if (camOn && localCamStream) list.push("me");
    if (remoteConnected && remoteProfile.camOn && remoteMediaStream) {
      list.push("remote");
    }
    return list;
  }, [
    anyScreenOn,
    camOn,
    localCamStream,
    remoteConnected,
    remoteProfile.camOn,
    remoteMediaStream,
  ]);

  // Reconcile mainSlot & miniSlots preserving exact slot positions
  useEffect(() => {
    if (!anyScreenOn) {
      setMainSlot("screen");
      setMiniSlots([]);
      return;
    }

    setMainSlot((prevMain) => {
      const nextMain = availableScreenModeIds.includes(prevMain)
        ? prevMain
        : "screen";
      setMiniSlots((prevMinis) => {
        const kept = prevMinis.filter(
          (id) => id !== nextMain && availableScreenModeIds.includes(id)
        );
        const missing = availableScreenModeIds.filter(
          (id) => id !== nextMain && !kept.includes(id)
        );
        return [...kept, ...missing];
      });
      return nextMain;
    });
  }, [anyScreenOn, availableScreenModeIds]);

  const handleSwapSlot = (slotIndex: number) => {
    const clickedId = miniSlots[slotIndex];
    if (!clickedId) return;
    const nextMinis = [...miniSlots];
    nextMinis[slotIndex] = mainSlot;
    setMainSlot(clickedId);
    setMiniSlots(nextMinis);
  };

  // Drag-to-corner gesture for floating PiP in landscape/fullscreen
  const handlePipPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    pipDragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
    };
  };

  const handlePipPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pipDragRef.current.active) return;
    const dx = e.clientX - pipDragRef.current.startX;
    const dy = e.clientY - pipDragRef.current.startY;
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
      pipDragRef.current.moved = true;
      setPipDragDelta({ x: dx, y: dy });
    }
  };

  const handlePipPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pipDragRef.current.active) return;
    const wasMoved = pipDragRef.current.moved;
    pipDragRef.current.active = false;
    setPipDragDelta({ x: 0, y: 0 });

    if (wasMoved) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const isLeft = e.clientX < vw / 2;
      const isTop = e.clientY < vh / 2;
      const nextCorner: PipCorner = isTop
        ? isLeft
          ? "tl"
          : "tr"
        : isLeft
        ? "bl"
        : "br";
      setPipCorner(nextCorner);
    }
  };

  const cyclePipCorner = (e: React.MouseEvent) => {
    e.stopPropagation();
    const order: PipCorner[] = ["br", "bl", "tl", "tr"];
    setPipCorner((prev) => order[(order.indexOf(prev) + 1) % order.length]);
  };

  const renderSlotVisual = (
    slotId: StreamSlotId,
    isMain: boolean
  ): React.ReactNode => {
    if (slotId === "screen") {
      return (
        <div className="relative w-full h-full flex items-center justify-center bg-[#07090c]">
          <StreamVideo
            stream={activeScreenStream}
            fit="contain"
            mirror={false}
          />
          {!isMain && (
            <span className="absolute bottom-1.5 left-2 px-1.5 py-0.5 rounded bg-black/70 text-[11px] text-zinc-200 flex items-center gap-1">
              <i className="bi bi-display" />
              <span>Pantalla</span>
            </span>
          )}
        </div>
      );
    }

    if (slotId === "me") {
      return (
        <div className="relative w-full h-full flex items-center justify-center bg-[#10141c]">
          <StreamVideo
            stream={localCamStream}
            fit={isMain ? "contain" : "cover"}
            mirror={facingMode === "user"}
          />
          <span className="absolute bottom-1.5 left-2 px-2 py-0.5 rounded bg-black/65 text-[11px] text-zinc-100 truncate max-w-[85%]">
            {session.userName}
          </span>
        </div>
      );
    }

    return (
      <div className="relative w-full h-full flex items-center justify-center bg-[#10141c]">
        <StreamVideo
          stream={remoteMediaStream}
          fit={isMain ? "contain" : "cover"}
          mirror={false}
        />
        <span className="absolute bottom-1.5 left-2 px-2 py-0.5 rounded bg-black/65 text-[11px] text-zinc-100 truncate max-w-[85%]">
          {remoteProfile.name}
        </span>
      </div>
    );
  };

  const isSlotSpeaking = (slotId: StreamSlotId) => {
    if (slotId === "me") return mySpeaking;
    if (slotId === "remote") return remoteProfile.speaking;
    return false;
  };

  const pipCornerPosClass: Record<PipCorner, string> = {
    tl: "top-3 left-3",
    tr: "top-3 right-8",
    bl: "bottom-3 left-3",
    br: "bottom-3 right-8",
  };

  const bothCamerasOffDuringScreen = anyScreenOn && miniSlots.length === 0;
  const myHasCam = !!(camOn && localCamStream);
  const remoteHasCam = !!(
    remoteConnected &&
    remoteProfile.camOn &&
    remoteMediaStream
  );
  const activeRegularCamCount = (myHasCam ? 1 : 0) + (remoteHasCam ? 1 : 0);

  // Auto-exit expanded camera view if that camera turns off or screen share starts
  useEffect(() => {
    if (anyScreenOn) {
      if (expandedCam) setExpandedCam(null);
      return;
    }
    if (expandedCam === "me" && !myHasCam) {
      setExpandedCam(null);
    } else if (expandedCam === "remote" && !remoteHasCam) {
      setExpandedCam(null);
    }
  }, [anyScreenOn, expandedCam, myHasCam, remoteHasCam]);

  // Adaptive camera box size for 2-person calls (scales down cleanly as more cameras turn on)
  const regularCamSizeClass = isPortraitMobile
    ? activeRegularCamCount === 1
      ? "w-[90vw] max-w-lg aspect-video max-h-[48dvh]"
      : "w-[90vw] max-w-lg aspect-video max-h-[38dvh]"
    : activeRegularCamCount === 1
    ? "w-[70vw] lg:w-[64vw] max-w-4xl aspect-video max-h-[74dvh]"
    : "w-[44vw] max-w-3xl aspect-video max-h-[72dvh]";

  return (
    <div
      ref={rootRef}
      className="relative w-full h-dvh bg-[#0b0d11] text-zinc-100 overflow-hidden select-none"
    >
      {/* Persistent Audio Outputs so swapping views NEVER interrupts voice or shared PC audio */}
      <StreamAudio stream={remoteMediaStream} />
      <StreamAudio stream={remoteScreenStream} />

      {/* Top Floating Toast when # Mesa is copied */}
      {copiedCode && (
        <div
          role="status"
          className="fixed top-5 inset-x-0 mx-auto w-fit z-50 px-4 py-2 rounded-full border border-emerald-400/80 bg-[#141820]/95 text-emerald-400 text-xs sm:text-sm font-semibold shadow-2xl flex items-center gap-2 pointer-events-none"
        >
          <i className="bi bi-check2-circle text-base" />
          <span># de mesa copiada ({mesaCode})</span>
        </div>
      )}

      {/* Top-Right Docked Handle + Control Mini-Modal */}
      <div
        onMouseEnter={() => {
          if (!isTouchDevice) setMenuOpen(true);
        }}
        onMouseLeave={() => {
          if (!isTouchDevice) setMenuOpen(false);
        }}
        className="fixed top-4 right-0 z-50 flex items-start"
      >
        {/* Floating Mini-Modal */}
        <div
          className={`transition-all duration-150 mr-1.5 p-3 rounded-2xl border-2 border-zinc-200 bg-[#12161e]/95 backdrop-blur-md shadow-2xl w-60 space-y-2 text-xs sm:text-sm ${
            menuOpen
              ? "opacity-100 translate-x-0 pointer-events-auto"
              : "opacity-0 translate-x-3 pointer-events-none"
          }`}
        >
          {/* Mesa Code Header */}
          <div className="flex items-center justify-between pb-2 border-b border-zinc-800">
            <span className="font-semibold text-zinc-100">
              Mesa #{mesaCode}
            </span>
            <button
              type="button"
              onClick={handleCopyMesa}
              className="px-2 py-0.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-sky-400 text-xs font-medium flex items-center gap-1 cursor-pointer transition"
            >
              <i className={`bi ${copiedCode ? "bi-check2" : "bi-clipboard"}`} />
              <span>{copiedCode ? "Copiado" : "Copiar"}</span>
            </button>
          </div>

          {/* Microphone Toggle */}
          <button
            type="button"
            onClick={handleToggleMic}
            className={`w-full px-3 py-2 rounded-xl flex items-center justify-between font-medium transition cursor-pointer ${
              micOn
                ? "bg-zinc-800/90 hover:bg-zinc-700 text-zinc-100"
                : "bg-red-500/15 border border-red-500/40 text-red-300"
            }`}
          >
            <span className="flex items-center gap-2">
              <i
                className={`bi ${
                  micOn ? "bi-mic-fill" : "bi-mic-mute-fill"
                } text-sm`}
              />
              <span>Micrófono</span>
            </span>
            <span className="font-mono text-xs">{micOn ? "ON" : "OFF"}</span>
          </button>

          {/* Discord-style Noise Suppression & Voice Gate Toggle */}
          <button
            type="button"
            onClick={handleToggleNoiseGate}
            title="Solo activa el micrófono cuando detecta voz y filtra ruido de fondo"
            className={`w-full px-3 py-2 rounded-xl flex items-center justify-between font-medium transition cursor-pointer ${
              noiseGateOn
                ? "bg-emerald-500/15 border border-emerald-400/50 text-emerald-300"
                : "bg-zinc-800/90 hover:bg-zinc-700 text-zinc-300"
            }`}
          >
            <span className="flex items-center gap-2">
              <i className="bi bi-soundwave text-sm" />
              <span>Supresión de ruido</span>
            </span>
            <span className="font-mono text-xs">
              {noiseGateOn ? "ON" : "OFF"}
            </span>
          </button>

          {/* Camera Toggle (+ Flip on Mobile) */}
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleToggleCam()}
              className={`flex-1 px-3 py-2 rounded-xl flex items-center justify-between font-medium transition cursor-pointer ${
                camOn
                  ? "bg-sky-500 text-zinc-950 font-semibold"
                  : "bg-zinc-800/90 hover:bg-zinc-700 text-zinc-100"
              }`}
            >
              <span className="flex items-center gap-2">
                <i
                  className={`bi ${
                    camOn
                      ? "bi-camera-video-fill"
                      : "bi-camera-video-off-fill"
                  } text-sm`}
                />
                <span>Cámara</span>
              </span>
              <span className="font-mono text-xs">{camOn ? "ON" : "OFF"}</span>
            </button>

            {isTouchDevice && camOn && (
              <button
                type="button"
                onClick={handleFlipMobileCamera}
                title="Cambiar cámara frontal/trasera"
                className="px-2.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 cursor-pointer transition"
              >
                <i className="bi bi-arrow-repeat text-sm" />
              </button>
            )}
          </div>

          {/* Screen Share Toggle + Quality Presets (Hidden on mobile browsers that block getDisplayMedia) */}
          {canShareScreen && (
            <>
              <button
                type="button"
                onClick={handleToggleScreenShare}
                className={`w-full px-3 py-2 rounded-xl flex items-center justify-between font-medium transition cursor-pointer ${
                  myScreenOn
                    ? "bg-emerald-400 text-zinc-950 font-semibold"
                    : "bg-zinc-800/90 hover:bg-zinc-700 text-zinc-100"
                }`}
              >
                <span className="flex items-center gap-2">
                  <i className="bi bi-display text-sm" />
                  <span>
                    {myScreenOn ? "Dejar de compartir" : "Compartir pantalla"}
                  </span>
                </span>
              </button>

              <div className="space-y-1.5 pt-1 border-t border-zinc-800/80">
                <div className="flex items-center gap-1.5 text-xs text-zinc-400 px-0.5">
                  <i className="bi bi-sliders text-xs" />
                  <span>Calidad de transmisión</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {SCREEN_QUALITY_PRESETS.map((preset) => {
                    const active = screenQuality === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => handleChangeScreenQuality(preset.id)}
                        className={`px-2 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer border ${
                          active
                            ? "bg-sky-500 text-zinc-950 border-sky-400 font-semibold"
                            : "bg-zinc-800/80 border-zinc-700/70 hover:bg-zinc-700 text-zinc-200"
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          {/* Fullscreen Toggle */}
          <button
            type="button"
            onClick={handleToggleFullscreen}
            className="w-full px-3 py-2 rounded-xl bg-zinc-800/90 hover:bg-zinc-700 text-zinc-100 flex items-center justify-between font-medium transition cursor-pointer"
          >
            <span className="flex items-center gap-2">
              <i
                className={`bi ${
                  isFullscreen ? "bi-fullscreen-exit" : "bi-fullscreen"
                } text-sm`}
              />
              <span>
                {isFullscreen ? "Salir pantalla completa" : "Pantalla completa"}
              </span>
            </span>
          </button>

          {/* Leave Mesa */}
          <button
            type="button"
            onClick={handleLeave}
            className="w-full px-3 py-2 rounded-xl border border-red-500/80 text-red-400 hover:bg-red-500/15 flex items-center justify-center gap-2 font-semibold transition cursor-pointer mt-1"
          >
            <i className="bi bi-box-arrow-right text-sm" />
            <span>Salir de mesa</span>
          </button>
        </div>

        {/* Right-edge Docked Vertical Handle (matching user's sketch) */}
        <button
          type="button"
          aria-label="Controles de llamada"
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen((prev) => !prev);
          }}
          className={`w-6 py-3.5 rounded-l-lg border-2 border-r-0 border-zinc-200 ${
            menuOpen ? "bg-zinc-100" : "bg-[#141820]"
          } flex flex-col items-center justify-center gap-1.5 shadow-lg cursor-pointer transition`}
        >
          <span
            className={`w-3 h-0.5 rounded-full ${
              menuOpen ? "bg-zinc-950" : "bg-zinc-200"
            }`}
          />
          <span
            className={`w-3 h-0.5 rounded-full ${
              menuOpen ? "bg-zinc-950" : "bg-zinc-200"
            }`}
          />
          <span
            className={`w-3 h-0.5 rounded-full ${
              menuOpen ? "bg-zinc-950" : "bg-zinc-200"
            }`}
          />
          <span
            className={`w-3 h-0.5 rounded-full ${
              menuOpen ? "bg-zinc-950" : "bg-zinc-200"
            }`}
          />
        </button>
      </div>

      {/* Permission Requesting State */}
      {requestingPerms ? (
        <div className="w-full h-full flex flex-col items-center justify-center gap-4 p-6 text-center">
          <UserAvatar
            avatar={session.avatar}
            name={session.userName}
            sizeClass="w-24 h-24"
            iconSizeClass="text-4xl"
          />
          <div className="space-y-1">
            <p className="text-sm sm:text-base font-medium text-zinc-100">
              Solicitando permisos de micrófono y cámara...
            </p>
            <p className="text-xs text-zinc-400">
              Mesa #{mesaCode} · {session.userName}
            </p>
          </div>
        </div>
      ) : !anyScreenOn && expandedCam ? (
        /* ==================== MODE A-EXPANDED: FULLSCREEN SINGLE CAMERA ==================== */
        <div
          onClick={() => {
            if (menuOpen) setMenuOpen(false);
          }}
          className="group/exp relative w-full h-full bg-[#07090c]"
        >
          <PinchZoomStage
            enableZoom={isTouchDevice}
            onTapStage={() => {
              if (isTouchDevice) {
                triggerTouchUsersReveal();
              } else if (menuOpen) {
                setMenuOpen(false);
              }
            }}
          >
            {renderSlotVisual(expandedCam, true)}
          </PinchZoomStage>

          {/* Reduce / Exit Expanded Camera Button */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setExpandedCam(null);
            }}
            title="Reducir cámara"
            className={`fixed top-4 left-4 z-40 px-3 py-2 rounded-xl border border-zinc-700 bg-[#141820]/90 hover:bg-zinc-800 text-zinc-100 text-xs sm:text-sm font-medium shadow-xl flex items-center gap-2 cursor-pointer transition ${
              isTouchDevice
                ? "opacity-100"
                : "opacity-0 group-hover/exp:opacity-100 focus:opacity-100"
            }`}
          >
            <i className="bi bi-arrows-angle-contract text-xs" />
            <span>Reducir</span>
          </button>

          {/* Other participant: mini camera (click to swap) if their cam is ON, else hover/tap avatars */}
          {expandedCam === "me" && remoteHasCam ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpandedCam("remote");
              }}
              title="Ampliar esta cámara"
              className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-30 w-40 h-24 sm:w-48 sm:h-28 rounded-xl overflow-hidden bg-[#141820] shadow-2xl cursor-pointer transition transform hover:scale-105 ${
                remoteProfile.speaking
                  ? "border-2 border-emerald-400"
                  : "border-2 border-zinc-200"
              }`}
            >
              {renderSlotVisual("remote", false)}
            </button>
          ) : expandedCam === "remote" && myHasCam ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpandedCam("me");
              }}
              title="Ampliar tu cámara"
              className={`fixed bottom-4 left-1/2 -translate-x-1/2 z-30 w-40 h-24 sm:w-48 sm:h-28 rounded-xl overflow-hidden bg-[#141820] shadow-2xl cursor-pointer transition transform hover:scale-105 ${
                mySpeaking
                  ? "border-2 border-emerald-400"
                  : "border-2 border-zinc-200"
              }`}
            >
              {renderSlotVisual("me", false)}
            </button>
          ) : (
            <div
              className={`group/bottom fixed bottom-0 inset-x-0 mx-auto w-72 h-20 z-30 flex items-end justify-center pb-4 ${
                isTouchDevice && !touchUsersVisible ? "pointer-events-none" : ""
              }`}
            >
              <div
                className={`flex items-center gap-4 px-4 py-2 rounded-full border border-zinc-700/80 bg-[#12161e]/90 backdrop-blur-md shadow-2xl transition-opacity duration-200 ${
                  isTouchDevice
                    ? touchUsersVisible
                      ? "opacity-100"
                      : "opacity-0"
                    : "opacity-0 group-hover/bottom:opacity-100"
                }`}
              >
                <UserAvatar
                  avatar={session.avatar}
                  name={session.userName}
                  speaking={mySpeaking}
                  sizeClass="w-11 h-11"
                  iconSizeClass="text-lg"
                />
                {remoteConnected && (
                  <UserAvatar
                    avatar={remoteProfile.avatar}
                    name={remoteProfile.name}
                    speaking={remoteProfile.speaking}
                    sizeClass="w-11 h-11"
                    iconSizeClass="text-lg"
                  />
                )}
              </div>
            </div>
          )}
        </div>
      ) : !anyScreenOn ? (
        /* ==================== MODE A: REGULAR CALL (NO SCREEN SHARE) ==================== */
        <div
          onClick={() => {
            if (menuOpen) setMenuOpen(false);
          }}
          className={`w-full h-full flex ${
            isPortraitMobile ? "flex-col" : "flex-row"
          } items-center justify-center gap-5 sm:gap-8 p-4 sm:p-8`}
        >
          {/* Local Participant */}
          <div className="flex flex-col items-center gap-2.5 min-w-0">
            {myHasCam ? (
              <div
                onDoubleClick={() => setExpandedCam("me")}
                className={`group/cam relative ${regularCamSizeClass} rounded-2xl overflow-hidden bg-[#141820] shadow-2xl transition-all ${
                  mySpeaking
                    ? "border-2 border-emerald-400 ring-4 ring-emerald-500/20"
                    : "border-2 border-zinc-300"
                }`}
              >
                <StreamVideo
                  stream={localCamStream}
                  fit="cover"
                  mirror={facingMode === "user"}
                />
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setExpandedCam("me");
                  }}
                  title="Hacer más grande la cámara"
                  aria-label="Hacer más grande la cámara"
                  className={`absolute top-3 right-3 z-20 w-9 h-9 rounded-xl border border-zinc-600/80 bg-black/65 hover:bg-black/85 text-zinc-100 flex items-center justify-center shadow-lg cursor-pointer transition ${
                    isTouchDevice
                      ? "opacity-100"
                      : "opacity-0 group-hover/cam:opacity-100 focus:opacity-100"
                  }`}
                >
                  <i className="bi bi-arrows-angle-expand text-sm" />
                </button>
              </div>
            ) : (
              <UserAvatar
                avatar={session.avatar}
                name={session.userName}
                speaking={mySpeaking}
                sizeClass="w-24 h-24 sm:w-28 sm:h-28"
                iconSizeClass="text-4xl sm:text-5xl"
              />
            )}
            <div className="flex items-center gap-1.5 text-sm font-medium text-zinc-200">
              <span>{session.userName}</span>
              {!micOn && (
                <i className="bi bi-mic-mute-fill text-red-400 text-xs" />
              )}
            </div>
          </div>

          {/* Remote Participant (or Waiting Indicator) */}
          {remoteConnected ? (
            <div className="flex flex-col items-center gap-2.5 min-w-0">
              {remoteHasCam ? (
                <div
                  onDoubleClick={() => setExpandedCam("remote")}
                  className={`group/cam relative ${regularCamSizeClass} rounded-2xl overflow-hidden bg-[#141820] shadow-2xl transition-all ${
                    remoteProfile.speaking
                      ? "border-2 border-emerald-400 ring-4 ring-emerald-500/20"
                      : "border-2 border-zinc-300"
                  }`}
                >
                  <StreamVideo
                    stream={remoteMediaStream}
                    fit="cover"
                    mirror={false}
                  />
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpandedCam("remote");
                    }}
                    title="Hacer más grande la cámara"
                    aria-label="Hacer más grande la cámara"
                    className={`absolute top-3 right-3 z-20 w-9 h-9 rounded-xl border border-zinc-600/80 bg-black/65 hover:bg-black/85 text-zinc-100 flex items-center justify-center shadow-lg cursor-pointer transition ${
                      isTouchDevice
                        ? "opacity-100"
                        : "opacity-0 group-hover/cam:opacity-100 focus:opacity-100"
                    }`}
                  >
                    <i className="bi bi-arrows-angle-expand text-sm" />
                  </button>
                </div>
              ) : (
                <UserAvatar
                  avatar={remoteProfile.avatar}
                  name={remoteProfile.name}
                  speaking={remoteProfile.speaking}
                  sizeClass="w-24 h-24 sm:w-28 sm:h-28"
                  iconSizeClass="text-4xl sm:text-5xl"
                />
              )}
              <div className="flex items-center gap-1.5 text-sm font-medium text-zinc-200">
                <span>{remoteProfile.name}</span>
                {!remoteProfile.micOn && (
                  <i className="bi bi-mic-mute-fill text-red-400 text-xs" />
                )}
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void handleCopyMesa();
              }}
              title="Haz clic para copiar el # de mesa"
              className="group flex flex-col items-center gap-2.5 cursor-pointer focus:outline-none"
            >
              <div
                className={`w-24 h-24 sm:w-28 sm:h-28 rounded-full border-2 border-dashed flex items-center justify-center transition-all duration-150 ${
                  copiedCode
                    ? "border-emerald-400 bg-emerald-500/10 text-emerald-400 scale-105"
                    : "border-zinc-700 group-hover:border-zinc-400 bg-[#12161e] group-hover:bg-[#171c26] text-zinc-500 group-hover:text-zinc-200"
                }`}
              >
                <i
                  className={`bi ${
                    copiedCode ? "bi-check2" : "bi-person-plus"
                  } text-3xl`}
                />
              </div>
              <span
                className={`text-xs sm:text-sm transition-colors flex items-center gap-1.5 ${
                  copiedCode
                    ? "text-emerald-400 font-semibold"
                    : "text-zinc-400 group-hover:text-zinc-200"
                }`}
              >
                {copiedCode ? (
                  <>
                    <i className="bi bi-clipboard-check" />
                    <span># de mesa copiada</span>
                  </>
                ) : (
                  <span>Mesa #{mesaCode} · Esperando...</span>
                )}
              </span>
            </button>
          )}
        </div>
      ) : bothCamerasOffDuringScreen ? (
        /* ==================== MODE B: SCREEN SHARE + BOTH CAMERAS OFF ==================== */
        <div className="relative w-full h-full bg-[#07090c]">
          <PinchZoomStage
            enableZoom={isTouchDevice}
            onTapStage={() => {
              if (isTouchDevice) {
                triggerTouchUsersReveal();
              } else if (menuOpen) {
                setMenuOpen(false);
              }
            }}
          >
            {renderSlotVisual("screen", true)}
          </PinchZoomStage>

          {/* Bottom-center User Avatars:
              - Desktop: invisible unless mouse hovers over bottom-center zone
              - Mobile/Touch: appears for 3s when screen is tapped */}
          <div
            className={`group/bottom fixed bottom-0 inset-x-0 mx-auto w-72 h-20 z-30 flex items-end justify-center pb-4 ${
              isTouchDevice && !touchUsersVisible ? "pointer-events-none" : ""
            }`}
          >
            <div
              className={`flex items-center gap-4 px-4 py-2 rounded-full border border-zinc-700/80 bg-[#12161e]/90 backdrop-blur-md shadow-2xl transition-opacity duration-200 ${
                isTouchDevice
                  ? touchUsersVisible
                    ? "opacity-100"
                    : "opacity-0"
                  : "opacity-0 group-hover/bottom:opacity-100"
              }`}
            >
              <UserAvatar
                avatar={session.avatar}
                name={session.userName}
                speaking={mySpeaking}
                sizeClass="w-11 h-11"
                iconSizeClass="text-lg"
              />
              {remoteConnected && (
                <UserAvatar
                  avatar={remoteProfile.avatar}
                  name={remoteProfile.name}
                  speaking={remoteProfile.speaking}
                  sizeClass="w-11 h-11"
                  iconSizeClass="text-lg"
                />
              )}
            </div>
          </div>
        </div>
      ) : isPortraitMobile ? (
        /* ==================== MODE C1: PORTRAIT MOBILE SCREEN SHARE + ACTIVE CAMERAS ==================== */
        <div
          onClick={() => {
            if (menuOpen) setMenuOpen(false);
          }}
          className="w-full h-full flex flex-col justify-between bg-[#07090c] p-2.5 gap-2.5"
        >
          {/* Unobstructed Main Stage above */}
          <div
            className={`relative flex-1 min-h-0 w-full rounded-xl overflow-hidden bg-[#0b0d11] ${
              isSlotSpeaking(mainSlot)
                ? "border-2 border-emerald-400"
                : "border border-zinc-800"
            }`}
          >
            <PinchZoomStage enableZoom={mainSlot === "screen"}>
              {renderSlotVisual(mainSlot, true)}
            </PinchZoomStage>
          </div>

          {/* Bottom Free Space holds Mini Slots cleanly without covering shared PC screen */}
          <div className="w-full h-28 shrink-0 flex items-center justify-center gap-2.5">
            {miniSlots.map((slotId, idx) => (
              <button
                key={slotId}
                type="button"
                onClick={() => handleSwapSlot(idx)}
                className={`relative flex-1 max-w-[180px] h-full rounded-xl overflow-hidden bg-[#141820] shadow-lg cursor-pointer transition active:scale-95 ${
                  isSlotSpeaking(slotId)
                    ? "border-2 border-emerald-400"
                    : "border-2 border-zinc-300"
                }`}
              >
                {renderSlotVisual(slotId, false)}
              </button>
            ))}
          </div>
        </div>
      ) : isLandscapeCompact ? (
        /* ==================== MODE C2: MOBILE LANDSCAPE / FULLSCREEN + FLOATING PIP CAMERAS ==================== */
        <div
          onClick={() => {
            if (menuOpen) setMenuOpen(false);
          }}
          className="relative w-full h-full bg-[#07090c]"
        >
          <PinchZoomStage enableZoom={mainSlot === "screen"}>
            {renderSlotVisual(mainSlot, true)}
          </PinchZoomStage>

          {pipMinimized ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setPipMinimized(false);
              }}
              className={`fixed ${pipCornerPosClass[pipCorner]} z-30 px-3 py-1.5 rounded-full border-2 border-zinc-200 bg-[#141820]/95 text-xs font-semibold text-zinc-100 shadow-xl flex items-center gap-1.5 cursor-pointer`}
            >
              <i className="bi bi-eye" />
              <span>Cámaras</span>
            </button>
          ) : (
            <div
              onPointerDown={handlePipPointerDown}
              onPointerMove={handlePipPointerMove}
              onPointerUp={handlePipPointerUp}
              style={{
                touchAction: "none",
                transform: `translate(${pipDragDelta.x}px, ${pipDragDelta.y}px)`,
              }}
              className={`fixed ${pipCornerPosClass[pipCorner]} z-30 flex items-center gap-2 p-1.5 rounded-2xl border border-zinc-700 bg-[#10141c]/95 backdrop-blur-md shadow-2xl`}
            >
              {miniSlots.map((slotId, idx) => (
                <button
                  key={slotId}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!pipDragRef.current.moved) {
                      handleSwapSlot(idx);
                    }
                  }}
                  className={`relative w-28 h-18 rounded-xl overflow-hidden bg-[#141820] cursor-pointer transition ${
                    isSlotSpeaking(slotId)
                      ? "border-2 border-emerald-400"
                      : "border-2 border-zinc-300"
                  }`}
                >
                  {renderSlotVisual(slotId, false)}
                </button>
              ))}

              <div className="flex flex-col gap-1.5 px-0.5">
                <button
                  type="button"
                  onClick={cyclePipCorner}
                  title="Cambiar de esquina"
                  className="w-7 h-7 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 flex items-center justify-center cursor-pointer"
                >
                  <i className="bi bi-arrows-move text-xs" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPipMinimized(true);
                  }}
                  title="Ocultar miniaturas"
                  className="w-7 h-7 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 flex items-center justify-center cursor-pointer"
                >
                  <i className="bi bi-eye-slash text-xs" />
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        /* ==================== MODE C3: DESKTOP SCREEN SHARE + CLICK-TO-SWAP FLOATING TILES ==================== */
        <div
          onClick={() => {
            if (menuOpen) setMenuOpen(false);
          }}
          className="relative w-full h-full bg-[#07090c]"
        >
          {/* Fullscreen Stage */}
          <div className="w-full h-full">
            {renderSlotVisual(mainSlot, true)}
          </div>

          {/* Floating Bottom Miniatures with Exact Slot Swap */}
          {pipMinimized ? (
            <button
              type="button"
              onClick={() => setPipMinimized(false)}
              className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 px-3.5 py-1.5 rounded-full border border-zinc-600 bg-[#141820]/90 hover:bg-zinc-800 text-xs font-medium text-zinc-200 shadow-xl flex items-center gap-2 cursor-pointer transition"
            >
              <i className="bi bi-eye" />
              <span>Mostrar miniaturas</span>
            </button>
          ) : (
            <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3">
              {miniSlots.map((slotId, idx) => (
                <button
                  key={slotId}
                  type="button"
                  onClick={() => handleSwapSlot(idx)}
                  title="Haz clic para intercambiar con la pantalla principal"
                  className={`relative w-44 h-28 rounded-xl overflow-hidden bg-[#141820] shadow-2xl cursor-pointer transition transform hover:scale-105 ${
                    isSlotSpeaking(slotId)
                      ? "border-2 border-emerald-400 ring-2 ring-emerald-500/25"
                      : "border-2 border-zinc-200"
                  }`}
                >
                  {renderSlotVisual(slotId, false)}
                </button>
              ))}

              <button
                type="button"
                onClick={() => setPipMinimized(true)}
                title="Ocultar miniaturas temporalmente"
                className="w-8 h-8 rounded-full border border-zinc-700 bg-[#141820]/90 hover:bg-zinc-800 text-zinc-300 flex items-center justify-center shadow-lg cursor-pointer transition"
              >
                <i className="bi bi-eye-slash text-xs" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
