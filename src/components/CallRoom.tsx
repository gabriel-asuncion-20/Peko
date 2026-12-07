"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DataConnection, MediaConnection, Peer } from "peerjs";
import UserAvatar from "./UserAvatar";
import { PinchZoomStage, StreamAudio, StreamVideo } from "./VideoStage";
import {
  createVoiceProcessor,
  VoiceProcessorController,
} from "@/utils/voiceProcessor";
import { TreeAudioMixer } from "@/utils/treeAudioMixer";
import {
  ActiveSession,
  DataPacket,
  generateMesaCode,
  getHostPeerId,
  MAX_MESA_USERS,
  MAX_ROOT_CHILDREN,
  MAX_SUBHOST_CHILDREN,
  PeerProfile,
} from "@/types/peko";

interface CallRoomProps {
  session: ActiveSession;
  onExit: (errorMessage?: string) => void;
}

// "screen" or `cam:${peerId}`
type StreamSlotId = string;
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
const STORAGE_VOICE_VOL_KEY = "peko_voice_vol_v1";
const STORAGE_STREAM_VOL_KEY = "peko_stream_vol_v1";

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
    if ("contentHint" in videoTrack) {
      videoTrack.contentHint = "motion";
    }
    await videoTrack.applyConstraints({
      width: { ideal: preset.width, max: preset.width },
      height: { ideal: preset.height, max: preset.height },
      frameRate: { ideal: preset.fps, max: preset.fps },
    });
  } catch {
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
        // Ignore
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

function detectIsMobileDevice(): boolean {
  if (typeof window === "undefined") return false;
  return (
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
    (window.matchMedia("(hover: none), (pointer: coarse)").matches &&
      Math.min(window.innerWidth, window.innerHeight) < 768)
  );
}

function isBluetoothDeviceLabel(label: string): boolean {
  return /\b(bluetooth|airpods|galaxy buds|pixel buds|buds|wireless|hands-free|handsfree|sco|headset bt|bt|wh-|wf-|jbl|sony|bose|beats|soundcore|anker|skullcandy|edifier|marshall)\b/i.test(
    label
  );
}

/**
 * Breadth-First Search (BFS) Sub-host slot allocator on Root Host `A`:
 * 1) Fills Root Host `A` up to MAX_ROOT_CHILDREN (3: B, C, D).
 * 2) Then fills Level-1 PC Sub-hosts (B -> C -> D) with 2 children each (E,F | G,H | I,J = 10 total).
 * 3) If any Level-1 node is on mobile (or deeper cascade needed), falls back cleanly across PC branches
 *    and then mobile branches so all 10 seats are always reachable.
 */
function selectBestTreeParentId(
  rootPeerId: string,
  roster: Map<string, PeerProfile>
): string | null {
  if (roster.size >= MAX_MESA_USERS) return null;

  const childrenByParent = new Map<string, PeerProfile[]>();
  for (const p of roster.values()) {
    if (p.parentId) {
      const list = childrenByParent.get(p.parentId) || [];
      list.push(p);
      childrenByParent.set(p.parentId, list);
    }
  }

  const rootChildren = childrenByParent.get(rootPeerId) || [];
  if (rootChildren.length < MAX_ROOT_CHILDREN) {
    return rootPeerId;
  }

  // BFS queue starting from root's direct children (Sub-hosts B, C, D), preferring PC nodes first at each level
  const sortCandidates = (nodes: PeerProfile[]) =>
    [...nodes].sort((a, b) => {
      if (a.isMobile !== b.isMobile) return a.isMobile ? 1 : -1;
      return a.joinedAt - b.joinedAt;
    });

  // Pass 1: PC nodes with < 2 children (matches exact 1 + 3 + (2+2+2) = 10 graph!)
  let currentLevel = sortCandidates(rootChildren);
  while (currentLevel.length > 0) {
    for (const candidate of currentLevel) {
      if (candidate.isMobile) continue;
      const kids = childrenByParent.get(candidate.peerId) || [];
      if (kids.length < 2) {
        return candidate.peerId;
      }
    }
    const nextLevel: PeerProfile[] = [];
    for (const node of currentLevel) {
      const kids = childrenByParent.get(node.peerId) || [];
      nextLevel.push(...kids);
    }
    currentLevel = sortCandidates(nextLevel);
  }

  // Pass 2: Any PC node with < MAX_SUBHOST_CHILDREN (3), or mobile fallback if everyone is on phones
  const allOrdered = sortCandidates(
    Array.from(roster.values()).filter((p) => p.peerId !== rootPeerId)
  );
  for (const candidate of allOrdered) {
    const kids = childrenByParent.get(candidate.peerId) || [];
    const cap = candidate.isMobile ? 2 : MAX_SUBHOST_CHILDREN;
    if (kids.length < cap) {
      return candidate.peerId;
    }
  }

  return rootPeerId;
}

function collectSubtreePeerIds(
  rootRemovedId: string,
  roster: Map<string, PeerProfile>
): string[] {
  const toRemove = new Set<string>([rootRemovedId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of roster.values()) {
      if (
        p.parentId &&
        toRemove.has(p.parentId) &&
        !toRemove.has(p.peerId)
      ) {
        toRemove.add(p.peerId);
        changed = true;
      }
    }
  }
  return Array.from(toRemove);
}

export default function CallRoom({ session, onExit }: CallRoomProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);

  const [mesaCode, setMesaCode] = useState(session.mesaCode);
  const mesaCodeRef = useRef(session.mesaCode);
  const isRootRef = useRef(session.role === "host");
  const joinedAtRef = useRef<number>(Date.now());

  // Device & Responsive state
  const [isTouchDevice, setIsTouchDevice] = useState(false);
  const [isPortraitMobile, setIsPortraitMobile] = useState(false);
  const [isLandscapeCompact, setIsLandscapeCompact] = useState(false);
  const [canShareScreen, setCanShareScreen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Controls & Overlays
  const [menuOpen, setMenuOpen] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [voiceVolume, setVoiceVolume] = useState(100);
  const voiceVolRef = useRef<number>(100);
  const prevVoiceVolRef = useRef<number>(100);
  const [streamVolume, setStreamVolume] = useState(100);
  const prevStreamVolRef = useRef<number>(100);

  // Audio Input / Output Devices & Live Bluetooth Detection
  const [audioInputs, setAudioInputs] = useState<MediaDeviceInfo[]>([]);
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [supportsOutputSelection, setSupportsOutputSelection] = useState(false);
  const [selectedInputId, setSelectedInputId] = useState<string>("default");
  const selectedInputIdRef = useRef<string>("default");
  const [selectedOutputId, setSelectedOutputId] = useState<string>("default");
  const selectedOutputIdRef = useRef<string>("default");
  const knownDeviceIdsRef = useRef<Set<string>>(new Set());
  const [btToast, setBtToast] = useState<string | null>(null);
  const btToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [copiedCode, setCopiedCode] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [touchUsersVisible, setTouchUsersVisible] = useState(false);
  const touchUsersTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Local media controls
  const [requestingPerms, setRequestingPerms] = useState(true);
  const [myPeerId, setMyPeerId] = useState<string>("me");
  const myPeerIdRef = useRef<string>("");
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

  // Tree Roster (up to 10 participants) & Streams
  const [rosterList, setRosterList] = useState<PeerProfile[]>([]);
  const rosterRef = useRef<Map<string, PeerProfile>>(new Map());

  const [localCamStream, setLocalCamStream] = useState<MediaStream | null>(null);
  const localCamStreamRef = useRef<MediaStream | null>(null);
  const [remoteCamStreams, setRemoteCamStreams] = useState<
    Record<string, MediaStream>
  >({});
  const remoteCamStreamsRef = useRef<Map<string, MediaStream>>(new Map());

  const [localScreenStream, setLocalScreenStream] = useState<MediaStream | null>(
    null
  );
  const localScreenStreamRef = useRef<MediaStream | null>(null);
  const [remoteScreenStream, setRemoteScreenStream] =
    useState<MediaStream | null>(null);
  const remoteScreenStreamRef = useRef<MediaStream | null>(null);
  const [activeSharerId, setActiveSharerId] = useState<string | null>(null);
  const activeSharerIdRef = useRef<string | null>(null);

  // Expanded regular camera & Screen-Share Swap slots
  const [expandedCamSlot, setExpandedCamSlot] = useState<string | null>(null);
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

  // WebRTC Tree Refs: 1 parent connection (if not root) + N child connections (if root or sub-host)
  const peerRef = useRef<Peer | null>(null);
  const parentConnRef = useRef<DataConnection | null>(null);
  const childConnsRef = useRef<Map<string, DataConnection>>(new Map());
  const audioCallsRef = useRef<Map<string, MediaConnection>>(new Map());
  // Outgoing relayed video calls keyed by `${kind}:${ownerId}:${targetNeighborId}`
  const videoRelayCallsRef = useRef<Map<string, MediaConnection>>(new Map());

  const voiceProcRef = useRef<VoiceProcessorController | null>(null);
  const audioMixerRef = useRef<TreeAudioMixer | null>(null);
  const realVideoTrackRef = useRef<MediaStreamTrack | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitingRef = useRef(false);

  const myProfileRef = useRef<PeerProfile>({
    peerId: "",
    parentId: null,
    joinedAt: joinedAtRef.current,
    isMobile: false,
    name: session.userName,
    avatar: session.avatar,
    micOn: false,
    camOn: false,
    screenOn: false,
    speaking: false,
  });

  const refreshRosterState = useCallback(() => {
    const arr = Array.from(rosterRef.current.values()).sort((a, b) => {
      if (a.peerId === myPeerIdRef.current) return -1;
      if (b.peerId === myPeerIdRef.current) return 1;
      return a.joinedAt - b.joinedAt;
    });
    setRosterList(arr);
  }, []);

  // Get all currently open tree neighbor DataConnections (parent + direct children)
  const getOpenNeighborConns = useCallback(
    (excludePeerId?: string): DataConnection[] => {
      const list: DataConnection[] = [];
      const pConn = parentConnRef.current;
      if (pConn && pConn.open && pConn.peer !== excludePeerId) {
        list.push(pConn);
      }
      for (const [cid, cConn] of childConnsRef.current.entries()) {
        if (cConn.open && cid !== excludePeerId) {
          list.push(cConn);
        }
      }
      return list;
    },
    []
  );

  const broadcastToNeighbors = useCallback(
    (packet: DataPacket, excludePeerId?: string) => {
      const targets = getOpenNeighborConns(excludePeerId);
      for (const conn of targets) {
        try {
          conn.send(packet);
        } catch {
          // Ignore transient send errors
        }
      }
    },
    [getOpenNeighborConns]
  );

  const syncMyProfile = useCallback(
    (patch: Partial<PeerProfile>) => {
      myProfileRef.current = { ...myProfileRef.current, ...patch };
      if (myPeerIdRef.current) {
        rosterRef.current.set(myPeerIdRef.current, myProfileRef.current);
        refreshRosterState();
      }
      broadcastToNeighbors({
        type: "peer-upsert",
        profile: myProfileRef.current,
      });
    },
    [broadcastToNeighbors, refreshRosterState]
  );

  // Environment & saved preferences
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
      myProfileRef.current.isMobile = detectIsMobileDevice();

      const canSetSink =
        (typeof AudioContext !== "undefined" &&
          "setSinkId" in AudioContext.prototype) ||
        (typeof HTMLMediaElement !== "undefined" &&
          "setSinkId" in HTMLMediaElement.prototype);
      setSupportsOutputSelection(canSetSink);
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
      const savedVVol = localStorage.getItem(STORAGE_VOICE_VOL_KEY);
      if (savedVVol !== null) {
        const num = Number(savedVVol);
        if (!Number.isNaN(num) && num >= 0 && num <= 200) {
          setVoiceVolume(num);
          voiceVolRef.current = num;
          if (num > 0) prevVoiceVolRef.current = num;
        }
      }
      const savedSVol = localStorage.getItem(STORAGE_STREAM_VOL_KEY);
      if (savedSVol !== null) {
        const num = Number(savedSVol);
        if (!Number.isNaN(num) && num >= 0 && num <= 200) {
          setStreamVolume(num);
          if (num > 0) prevStreamVolRef.current = num;
        }
      }
    } catch {
      // Ignore
    }
    window.addEventListener("resize", updateEnv);
    document.addEventListener("fullscreenchange", onFsChange);
    return () => {
      window.removeEventListener("resize", updateEnv);
      document.removeEventListener("fullscreenchange", onFsChange);
    };
  }, []);

  const handleSpeakingState = useCallback(
    (speaking: boolean) => {
      setMySpeaking(speaking);
      if (myProfileRef.current.speaking !== speaking) {
        myProfileRef.current.speaking = speaking;
        if (myPeerIdRef.current) {
          const me = rosterRef.current.get(myPeerIdRef.current);
          if (me) {
            rosterRef.current.set(myPeerIdRef.current, { ...me, speaking });
          }
        }
        broadcastToNeighbors({
          type: "peer-speaking",
          peerId: myPeerIdRef.current,
          speaking,
        });
      }
    },
    [broadcastToNeighbors]
  );

  const showBluetoothToast = useCallback((msg: string) => {
    setBtToast(msg);
    if (btToastTimerRef.current) clearTimeout(btToastTimerRef.current);
    btToastTimerRef.current = setTimeout(() => {
      setBtToast(null);
    }, 3200);
  }, []);

  const handleSelectInputDevice = useCallback(
    async (deviceId: string, keepCurrentMicState = true) => {
      selectedInputIdRef.current = deviceId;
      setSelectedInputId(deviceId);

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...(deviceId && deviceId !== "default"
              ? { deviceId: { exact: deviceId } }
              : {}),
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
        const newTrack = stream.getAudioTracks()[0];
        if (!newTrack) return;

        const shouldEnable = keepCurrentMicState
          ? myProfileRef.current.micOn
          : true;
        newTrack.enabled = shouldEnable;

        const oldProc = voiceProcRef.current;
        const newProc = await createVoiceProcessor(
          newTrack,
          noiseGateRef.current,
          handleSpeakingState
        );
        newProc.setMicEnabled(shouldEnable);
        voiceProcRef.current = newProc;
        audioMixerRef.current?.setLocalTrack(newProc.outputTrack);
        oldProc?.destroy();

        setMicOn(shouldEnable);
        syncMyProfile({ micOn: shouldEnable });
      } catch {
        // Fallback to default mic if specific device failed
        if (deviceId !== "default") {
          selectedInputIdRef.current = "default";
          setSelectedInputId("default");
        }
      }
    },
    [handleSpeakingState, syncMyProfile]
  );

  const handleSelectOutputDevice = useCallback(async (deviceId: string) => {
    selectedOutputIdRef.current = deviceId;
    setSelectedOutputId(deviceId);
    await audioMixerRef.current?.setOutputDevice(deviceId);
  }, []);

  const refreshAudioDevices = useCallback(
    async (fromHotplug = false) => {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const inputs = all.filter((d) => d.kind === "audioinput" && d.deviceId);
        const outputs = all.filter(
          (d) => d.kind === "audiooutput" && d.deviceId
        );

        setAudioInputs(inputs);
        setAudioOutputs(outputs);

        if (fromHotplug && knownDeviceIdsRef.current.size > 0) {
          // 1) Auto-detect newly connected Bluetooth output or input
          const newBtOutput = outputs.find(
            (d) =>
              !knownDeviceIdsRef.current.has(`out:${d.deviceId}`) &&
              isBluetoothDeviceLabel(d.label)
          );
          const newBtInput = inputs.find(
            (d) =>
              !knownDeviceIdsRef.current.has(`in:${d.deviceId}`) &&
              isBluetoothDeviceLabel(d.label)
          );

          if (newBtOutput) {
            await handleSelectOutputDevice(newBtOutput.deviceId);
            showBluetoothToast(
              `Bluetooth conectado: ${newBtOutput.label || "Audio Bluetooth"}`
            );
          }
          if (newBtInput) {
            await handleSelectInputDevice(newBtInput.deviceId, true);
            if (!newBtOutput) {
              showBluetoothToast(
                `Bluetooth conectado: ${
                  newBtInput.label || "Micrófono Bluetooth"
                }`
              );
            }
          }

          // 2) Fallback to default if the active device was disconnected/powered off
          if (
            selectedInputIdRef.current !== "default" &&
            !inputs.some((d) => d.deviceId === selectedInputIdRef.current)
          ) {
            await handleSelectInputDevice("default", true);
          }
          if (
            selectedOutputIdRef.current !== "default" &&
            !outputs.some((d) => d.deviceId === selectedOutputIdRef.current)
          ) {
            await handleSelectOutputDevice("default");
          }
        }

        const nextKnown = new Set<string>();
        inputs.forEach((d) => nextKnown.add(`in:${d.deviceId}`));
        outputs.forEach((d) => nextKnown.add(`out:${d.deviceId}`));
        knownDeviceIdsRef.current = nextKnown;
      } catch {
        // Ignore enumerate errors
      }
    },
    [handleSelectInputDevice, handleSelectOutputDevice, showBluetoothToast]
  );

  useEffect(() => {
    const onDeviceChange = () => {
      void refreshAudioDevices(true);
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      navigator.mediaDevices?.removeEventListener?.(
        "devicechange",
        onDeviceChange
      );
    };
  }, [refreshAudioDevices]);
  const pushVideoToNeighbor = useCallback(
    (
      neighborPeerId: string,
      stream: MediaStream,
      kind: "screen" | "cam",
      ownerId: string
    ) => {
      const peer = peerRef.current;
      if (!peer || !neighborPeerId || neighborPeerId === ownerId) return;

      const key = `${kind}:${ownerId}:${neighborPeerId}`;
      const prev = videoRelayCallsRef.current.get(key);
      if (prev) {
        try {
          prev.close();
        } catch {
          // Ignore
        }
      }

      const call = peer.call(neighborPeerId, stream, {
        metadata: { kind, ownerId },
      });
      videoRelayCallsRef.current.set(key, call);

      if (kind === "screen") {
        attachScreenQualityEnforcement(call.peerConnection, () =>
          getQualityPreset(screenQualityRef.current)
        );
      }

      call.on("close", () => {
        if (videoRelayCallsRef.current.get(key) === call) {
          videoRelayCallsRef.current.delete(key);
        }
      });
    },
    []
  );

  // Relay a screen or camera stream to ALL open neighbors except `excludePeerId`
  const relayVideoToNeighbors = useCallback(
    (
      stream: MediaStream,
      kind: "screen" | "cam",
      ownerId: string,
      excludePeerId?: string
    ) => {
      const conns = getOpenNeighborConns(excludePeerId);
      for (const c of conns) {
        pushVideoToNeighbor(c.peer, stream, kind, ownerId);
      }
    },
    [getOpenNeighborConns, pushVideoToNeighbor]
  );

  const closeRelaysForOwner = useCallback(
    (kind: "screen" | "cam", ownerId?: string) => {
      for (const [key, call] of Array.from(
        videoRelayCallsRef.current.entries()
      )) {
        if (
          key.startsWith(`${kind}:`) &&
          (!ownerId || key.startsWith(`${kind}:${ownerId}:`))
        ) {
          try {
            call.close();
          } catch {
            // Ignore
          }
          videoRelayCallsRef.current.delete(key);
        }
      }
    },
    []
  );

  const stopScreenShare = useCallback(() => {
    const stream = localScreenStreamRef.current;
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      localScreenStreamRef.current = null;
    }
    closeRelaysForOwner("screen", myPeerIdRef.current);
    setLocalScreenStream(null);
    setMyScreenOn(false);
    if (activeSharerIdRef.current === myPeerIdRef.current) {
      activeSharerIdRef.current = null;
      setActiveSharerId(null);
      broadcastToNeighbors({ type: "screen-owner", sharerId: null });
    }
    syncMyProfile({ screenOn: false });
  }, [broadcastToNeighbors, closeRelaysForOwner, syncMyProfile]);

  // Establish Mix-Minus Audio Call to a newly accepted parent
  const startAudioCallToParent = useCallback((parentPeerId: string) => {
    const peer = peerRef.current;
    const mixer = audioMixerRef.current;
    if (!peer || !mixer) return;

    const outTrack = mixer.getOrCreateOutputTrack(parentPeerId);
    const call = peer.call(parentPeerId, new MediaStream([outTrack]), {
      metadata: { kind: "audio" },
    });
    audioCallsRef.current.set(parentPeerId, call);

    call.on("stream", (inStream) => {
      mixer.setNeighborInputStream(parentPeerId, inStream);
    });
    call.on("close", () => {
      mixer.removeNeighbor(parentPeerId);
      audioCallsRef.current.delete(parentPeerId);
    });
  }, []);

  // Push all currently active video streams (screen + active cameras) to a newly joined neighbor
  const pushExistingVideosToNewNeighbor = useCallback(
    (neighborPeerId: string) => {
      const sharer = activeSharerIdRef.current;
      const sStream =
        localScreenStreamRef.current || remoteScreenStreamRef.current;
      if (sharer && sStream) {
        pushVideoToNeighbor(neighborPeerId, sStream, "screen", sharer);
      }

      if (localCamStreamRef.current && myProfileRef.current.camOn) {
        pushVideoToNeighbor(
          neighborPeerId,
          localCamStreamRef.current,
          "cam",
          myPeerIdRef.current
        );
      }

      for (const [camOwnerId, cStream] of remoteCamStreamsRef.current.entries()) {
        pushVideoToNeighbor(neighborPeerId, cStream, "cam", camOwnerId);
      }
    },
    [pushVideoToNeighbor]
  );

  // Remove a list of departed peerIds from local roster & clean up their streams
  const applyRemovedPeers = useCallback(
    (peerIds: string[]) => {
      let camMapChanged = false;
      for (const pid of peerIds) {
        if (pid === myPeerIdRef.current) continue;
        rosterRef.current.delete(pid);
        audioMixerRef.current?.removeNeighbor(pid);

        const aCall = audioCallsRef.current.get(pid);
        if (aCall) {
          try {
            aCall.close();
          } catch {
            // Ignore
          }
          audioCallsRef.current.delete(pid);
        }

        if (remoteCamStreamsRef.current.has(pid)) {
          remoteCamStreamsRef.current.delete(pid);
          camMapChanged = true;
        }
        closeRelaysForOwner("cam", pid);

        if (activeSharerIdRef.current === pid) {
          activeSharerIdRef.current = null;
          setActiveSharerId(null);
          remoteScreenStreamRef.current = null;
          setRemoteScreenStream(null);
          closeRelaysForOwner("screen", pid);
        }
      }

      if (camMapChanged) {
        setRemoteCamStreams(Object.fromEntries(remoteCamStreamsRef.current));
      }
      refreshRosterState();
    },
    [closeRelaysForOwner, refreshRosterState]
  );

  // Main Initialization & Tree Engine
  useEffect(() => {
    let cancelled = false;

    const init = async () => {
      setRequestingPerms(true);

      let acquiredAudioTrack: MediaStreamTrack | null = null;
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
        bothStream.getVideoTracks().forEach((vt) => vt.stop());
      } catch {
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
        return;
      }

      let processedLocalAudio: MediaStreamTrack | null = null;
      if (acquiredAudioTrack) {
        const initialDevId = acquiredAudioTrack.getSettings?.()?.deviceId;
        if (initialDevId) {
          selectedInputIdRef.current = initialDevId;
          setSelectedInputId(initialDevId);
        }
        acquiredAudioTrack.enabled = true;
        const proc = await createVoiceProcessor(
          acquiredAudioTrack,
          noiseGateRef.current,
          handleSpeakingState
        );
        if (cancelled) {
          proc.destroy();
          return;
        }
        voiceProcRef.current = proc;
        processedLocalAudio = proc.outputTrack;
        setMicOn(true);
        myProfileRef.current.micOn = true;
      } else {
        setMicOn(false);
        myProfileRef.current.micOn = false;
      }

      const mixer = new TreeAudioMixer(
        processedLocalAudio,
        voiceVolRef.current
      );
      audioMixerRef.current = mixer;

      // Populate input/output device lists & auto-route if Bluetooth output is already connected
      await refreshAudioDevices(false);
      if (navigator.mediaDevices?.enumerateDevices) {
        try {
          const devs = await navigator.mediaDevices.enumerateDevices();
          const btOut = devs.find(
            (d) =>
              d.kind === "audiooutput" &&
              d.deviceId &&
              isBluetoothDeviceLabel(d.label)
          );
          if (btOut) {
            selectedOutputIdRef.current = btOut.deviceId;
            setSelectedOutputId(btOut.deviceId);
            await mixer.setOutputDevice(btOut.deviceId);
          }
        } catch {
          // Ignore
        }
      }

      setRequestingPerms(false);

      const { Peer } = await import("peerjs");
      if (cancelled) return;

      const clearAllTreeLinks = () => {
        if (parentConnRef.current) {
          try {
            parentConnRef.current.close();
          } catch {
            // Ignore
          }
          parentConnRef.current = null;
        }
        for (const c of childConnsRef.current.values()) {
          try {
            c.close();
          } catch {
            // Ignore
          }
        }
        childConnsRef.current.clear();
        for (const ac of audioCallsRef.current.values()) {
          try {
            ac.close();
          } catch {
            // Ignore
          }
        }
        audioCallsRef.current.clear();
        for (const vc of videoRelayCallsRef.current.values()) {
          try {
            vc.close();
          } catch {
            // Ignore
          }
        }
        videoRelayCallsRef.current.clear();
      };

      // Probe Root Host `#XXXX` to find a new parent branch when reconnecting after a Sub-host/Root left
      const probeRootForParent = (code: string): Promise<string | "full" | null> => {
        return new Promise((resolve) => {
          const p = peerRef.current;
          if (!p || !p.open) {
            resolve(null);
            return;
          }
          let done = false;
          const finish = (res: string | "full" | null) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            resolve(res);
          };
          const t = setTimeout(() => finish(null), 2600);
          const probeConn = p.connect(getHostPeerId(code), {
            reliable: true,
            metadata: { probe: true },
          });
          probeConn.on("data", (d) => {
            const pkt = d as {
              type?: string;
              status?: string;
              targetPeerId?: string;
            } | null;
            if (!pkt) return;
            if (
              pkt.type === "room-full" ||
              (pkt.type === "probe-result" && pkt.status === "full")
            ) {
              try {
                probeConn.close();
              } catch {
                // Ignore
              }
              finish("full");
            } else if (
              pkt.type === "probe-result" &&
              pkt.status === "ok" &&
              pkt.targetPeerId
            ) {
              try {
                probeConn.close();
              } catch {
                // Ignore
              }
              finish(pkt.targetPeerId);
            }
          });
          probeConn.on("error", () => finish(null));
          probeConn.on("close", () => finish(null));
        });
      };

      const handleDataMessage = (senderConn: DataConnection, raw: unknown) => {
        const pkt = raw as DataPacket;
        if (!pkt || typeof pkt !== "object") return;

        switch (pkt.type) {
          case "join-request": {
            // A child node wants to attach directly under THIS node (Root Host or Sub-host)
            if (rosterRef.current.size >= MAX_MESA_USERS) {
              senderConn.send({ type: "room-full" });
              setTimeout(() => senderConn.close(), 200);
              return;
            }

            const maxDirect = isRootRef.current
              ? MAX_ROOT_CHILDREN
              : MAX_SUBHOST_CHILDREN;

            if (childConnsRef.current.size >= maxDirect) {
              if (isRootRef.current) {
                const nextParent = selectBestTreeParentId(
                  myPeerIdRef.current,
                  rosterRef.current
                );
                if (!nextParent) {
                  senderConn.send({ type: "room-full" });
                } else {
                  senderConn.send({
                    type: "redirect",
                    targetPeerId: nextParent,
                  });
                }
              } else {
                // Sub-host full -> bounce back to Root Host to pick the next BFS branch
                senderConn.send({
                  type: "redirect",
                  targetPeerId: getHostPeerId(mesaCodeRef.current),
                });
              }
              setTimeout(() => senderConn.close(), 250);
              return;
            }

            const childProfile: PeerProfile = {
              ...pkt.profile,
              peerId: senderConn.peer,
              parentId: myPeerIdRef.current,
            };

            childConnsRef.current.set(senderConn.peer, senderConn);
            rosterRef.current.set(senderConn.peer, childProfile);
            refreshRosterState();

            senderConn.send({
              type: "join-accepted",
              roster: Array.from(rosterRef.current.values()),
              activeSharerId: activeSharerIdRef.current,
            });

            // Flood new peer up & across the rest of the tree
            broadcastToNeighbors(
              { type: "peer-upsert", profile: childProfile },
              senderConn.peer
            );

            // Push any active screen or cameras to this newly joined child
            setTimeout(() => {
              if (senderConn.open) {
                pushExistingVideosToNewNeighbor(senderConn.peer);
              }
            }, 180);
            break;
          }

          case "join-accepted": {
            parentConnRef.current = senderConn;
            myProfileRef.current.parentId = senderConn.peer;

            const nextMap = new Map<string, PeerProfile>();
            for (const p of pkt.roster) {
              nextMap.set(p.peerId, p);
            }
            nextMap.set(myPeerIdRef.current, myProfileRef.current);
            rosterRef.current = nextMap;
            activeSharerIdRef.current = pkt.activeSharerId;
            setActiveSharerId(pkt.activeSharerId);
            refreshRosterState();

            // Forward updated roster down to any existing children we might hold
            if (childConnsRef.current.size > 0) {
              broadcastToNeighbors(
                {
                  type: "roster-sync",
                  roster: Array.from(rosterRef.current.values()),
                  activeSharerId: activeSharerIdRef.current,
                },
                senderConn.peer
              );
              // Also push our children's profiles up to the new parent
              for (const p of rosterRef.current.values()) {
                if (p.peerId !== senderConn.peer) {
                  senderConn.send({ type: "peer-upsert", profile: p });
                }
              }
            }

            startAudioCallToParent(senderConn.peer);
            pushExistingVideosToNewNeighbor(senderConn.peer);
            break;
          }

          case "redirect": {
            try {
              senderConn.close();
            } catch {
              // Ignore
            }
            connectToParentNode(pkt.targetPeerId);
            break;
          }

          case "room-full": {
            if (!exitingRef.current) {
              exitingRef.current = true;
              onExit("Esta mesa está llena");
            }
            break;
          }

          case "roster-sync": {
            for (const p of pkt.roster) {
              if (p.peerId !== myPeerIdRef.current) {
                rosterRef.current.set(p.peerId, p);
              }
            }
            activeSharerIdRef.current = pkt.activeSharerId;
            setActiveSharerId(pkt.activeSharerId);
            refreshRosterState();
            broadcastToNeighbors(pkt, senderConn.peer);
            break;
          }

          case "peer-upsert": {
            if (pkt.profile.peerId !== myPeerIdRef.current) {
              const prev = rosterRef.current.get(pkt.profile.peerId);
              rosterRef.current.set(pkt.profile.peerId, pkt.profile);
              if (prev?.camOn && !pkt.profile.camOn) {
                remoteCamStreamsRef.current.delete(pkt.profile.peerId);
                setRemoteCamStreams(
                  Object.fromEntries(remoteCamStreamsRef.current)
                );
                closeRelaysForOwner("cam", pkt.profile.peerId);
              }
              refreshRosterState();
            }
            broadcastToNeighbors(pkt, senderConn.peer);
            break;
          }

          case "peer-speaking": {
            const target = rosterRef.current.get(pkt.peerId);
            if (target && target.speaking !== pkt.speaking) {
              rosterRef.current.set(pkt.peerId, {
                ...target,
                speaking: pkt.speaking,
              });
              refreshRosterState();
            }
            broadcastToNeighbors(pkt, senderConn.peer);
            break;
          }

          case "peers-removed": {
            applyRemovedPeers(pkt.peerIds);
            broadcastToNeighbors(pkt, senderConn.peer);
            break;
          }

          case "screen-owner": {
            const prevSharer = activeSharerIdRef.current;
            activeSharerIdRef.current = pkt.sharerId;
            setActiveSharerId(pkt.sharerId);

            // If someone else took over screen share while I was sharing, stop mine cleanly
            if (
              pkt.sharerId &&
              pkt.sharerId !== myPeerIdRef.current &&
              localScreenStreamRef.current
            ) {
              localScreenStreamRef.current
                .getTracks()
                .forEach((t) => t.stop());
              localScreenStreamRef.current = null;
              setLocalScreenStream(null);
              setMyScreenOn(false);
              myProfileRef.current.screenOn = false;
            }
            if (!pkt.sharerId) {
              remoteScreenStreamRef.current = null;
              setRemoteScreenStream(null);
              if (prevSharer) closeRelaysForOwner("screen", prevSharer);
            }
            broadcastToNeighbors(pkt, senderConn.peer);
            break;
          }

          case "leave": {
            if (childConnsRef.current.get(senderConn.peer) === senderConn) {
              handleChildDisconnected(senderConn.peer);
            } else if (parentConnRef.current === senderConn) {
              handleParentDisconnected();
            }
            break;
          }
        }
      };

      const handleChildDisconnected = (childPeerId: string) => {
        childConnsRef.current.delete(childPeerId);
        const removedIds = collectSubtreePeerIds(
          childPeerId,
          rosterRef.current
        );
        applyRemovedPeers(removedIds);
        broadcastToNeighbors({ type: "peers-removed", peerIds: removedIds });
      };

      const handleParentDisconnected = () => {
        if (cancelled || exitingRef.current) return;
        const lostParentId = parentConnRef.current?.peer;
        parentConnRef.current = null;
        if (lostParentId) {
          audioMixerRef.current?.removeNeighbor(lostParentId);
          const aCall = audioCallsRef.current.get(lostParentId);
          if (aCall) {
            try {
              aCall.close();
            } catch {
              // Ignore
            }
            audioCallsRef.current.delete(lostParentId);
          }
        }

        const rootId = getHostPeerId(mesaCodeRef.current);

        // Determine if Root Host `A` itself left and whether WE are the #1 deterministic heir
        if (lostParentId === rootId) {
          const candidates = Array.from(rosterRef.current.values())
            .filter((p) => p.peerId !== rootId)
            .sort((a, b) => {
              if (a.isMobile !== b.isMobile) return a.isMobile ? 1 : -1;
              return a.joinedAt - b.joinedAt;
            });

          if (
            candidates.length === 0 ||
            candidates[0].peerId === myPeerIdRef.current
          ) {
            // We inherit Root Host `peko-mesa-v1-XXXX`!
            clearAllTreeLinks();
            const oldPeer = peerRef.current;
            peerRef.current = null;
            try {
              oldPeer?.destroy();
            } catch {
              // Ignore
            }
            rosterRef.current.clear();
            remoteCamStreamsRef.current.clear();
            setRemoteCamStreams({});
            remoteScreenStreamRef.current = null;
            setRemoteScreenStream(null);
            startPeerNode(mesaCodeRef.current, "takeover-root", 0);
            return;
          }
        }

        // Otherwise (a Sub-host left, or another sibling is inheriting Root Host):
        // Automatically re-graft onto `#XXXX`!
        const attemptRegraft = async (attempt: number) => {
          if (cancelled || exitingRef.current || isRootRef.current) return;
          const res = await probeRootForParent(mesaCodeRef.current);
          if (cancelled || exitingRef.current) return;
          if (res === "full") {
            exitingRef.current = true;
            onExit("Esta mesa está llena");
            return;
          }
          if (res) {
            connectToParentNode(res);
            return;
          }
          if (attempt < 7) {
            reconnectTimerRef.current = setTimeout(
              () => void attemptRegraft(attempt + 1),
              700
            );
          } else {
            // Nobody claimed Root -> promote ourselves to Root so mesa never dies!
            clearAllTreeLinks();
            const oldPeer = peerRef.current;
            peerRef.current = null;
            try {
              oldPeer?.destroy();
            } catch {
              // Ignore
            }
            rosterRef.current.clear();
            startPeerNode(mesaCodeRef.current, "takeover-root", 0);
          }
        };

        reconnectTimerRef.current = setTimeout(
          () => void attemptRegraft(0),
          650
        );
      };

      const wireDataConnection = (conn: DataConnection, isParent: boolean) => {
        conn.on("data", (d) => handleDataMessage(conn, d));
        conn.on("close", () => {
          if (isParent && parentConnRef.current === conn) {
            handleParentDisconnected();
          } else if (childConnsRef.current.get(conn.peer) === conn) {
            handleChildDisconnected(conn.peer);
          }
        });
        conn.on("error", () => {
          if (isParent && parentConnRef.current === conn) {
            handleParentDisconnected();
          } else if (childConnsRef.current.get(conn.peer) === conn) {
            handleChildDisconnected(conn.peer);
          }
        });
      };

      const connectToParentNode = (targetParentId: string) => {
        const peer = peerRef.current;
        if (!peer || !peer.open || cancelled || exitingRef.current) return;

        const conn = peer.connect(targetParentId, { reliable: true });
        wireDataConnection(conn, true);

        conn.on("open", () => {
          conn.send({
            type: "join-request",
            profile: {
              ...myProfileRef.current,
              peerId: myPeerIdRef.current,
              parentId: targetParentId,
            },
          });
        });
      };

      const startPeerNode = (
        codeToUse: string,
        mode: "initial-root" | "guest" | "takeover-root",
        takeoverAttempt = 0
      ) => {
        if (cancelled || exitingRef.current) return;

        const asRoot = mode === "initial-root" || mode === "takeover-root";
        isRootRef.current = asRoot;

        const requestedId = asRoot ? getHostPeerId(codeToUse) : undefined;
        const peer = requestedId
          ? new Peer(requestedId, {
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
          if (mode === "initial-root" && err.type === "unavailable-id") {
            try {
              peer.destroy();
            } catch {
              // Ignore
            }
            const nextCode = generateMesaCode();
            mesaCodeRef.current = nextCode;
            setMesaCode(nextCode);
            startPeerNode(nextCode, "initial-root");
            return;
          }
          if (mode === "takeover-root" && err.type === "unavailable-id") {
            try {
              peer.destroy();
            } catch {
              // Ignore
            }
            if (takeoverAttempt < 14) {
              reconnectTimerRef.current = setTimeout(() => {
                startPeerNode(codeToUse, "takeover-root", takeoverAttempt + 1);
              }, 500);
            }
            return;
          }
          if (
            mode === "guest" &&
            err.type === "peer-unavailable" &&
            !parentConnRef.current
          ) {
            // Target Sub-host may have just left -> ask Root Host `#XXXX` for another slot
            void (async () => {
              const fallbackTarget = await probeRootForParent(codeToUse);
              if (fallbackTarget === "full") {
                exitingRef.current = true;
                onExit("Esta mesa está llena");
              } else if (fallbackTarget) {
                connectToParentNode(fallbackTarget);
              } else {
                exitingRef.current = true;
                onExit("El número de mesa es inválido");
              }
            })();
          }
        });

        peer.on("connection", (incomingConn) => {
          const meta = incomingConn.metadata as { probe?: boolean } | undefined;
          if (meta?.probe) {
            incomingConn.on("open", () => {
              const target = selectBestTreeParentId(
                myPeerIdRef.current,
                rosterRef.current
              );
              if (!target) {
                incomingConn.send({ type: "probe-result", status: "full" });
              } else {
                incomingConn.send({
                  type: "probe-result",
                  status: "ok",
                  targetPeerId: target,
                });
              }
            });
            return;
          }

          wireDataConnection(incomingConn, false);
        });

        peer.on("call", (incomingCall) => {
          const meta = incomingCall.metadata as
            | { kind?: "audio" | "screen" | "cam"; ownerId?: string }
            | undefined;

          if (meta?.kind === "screen") {
            const ownerId = meta.ownerId || incomingCall.peer;
            incomingCall.on("stream", (sStream) => {
              // PeerJS fires "stream" once per track (video + audio) -> relay only once
              if (remoteScreenStreamRef.current === sStream) return;
              remoteScreenStreamRef.current = sStream;
              setRemoteScreenStream(sStream);
              activeSharerIdRef.current = ownerId;
              setActiveSharerId(ownerId);
              // Sub-host / Root relay: forward shared screen to all OTHER tree neighbors!
              relayVideoToNeighbors(
                sStream,
                "screen",
                ownerId,
                incomingCall.peer
              );
            });
            incomingCall.on("close", () => {
              if (activeSharerIdRef.current === ownerId) {
                remoteScreenStreamRef.current = null;
                setRemoteScreenStream(null);
              }
            });
            incomingCall.answer();
            return;
          }

          if (meta?.kind === "cam" && meta.ownerId) {
            const ownerId = meta.ownerId;
            incomingCall.on("stream", (cStream) => {
              if (remoteCamStreamsRef.current.get(ownerId) === cStream) return;
              remoteCamStreamsRef.current.set(ownerId, cStream);
              setRemoteCamStreams(
                Object.fromEntries(remoteCamStreamsRef.current)
              );
              // Relay camera stream to all OTHER tree neighbors!
              relayVideoToNeighbors(
                cStream,
                "cam",
                ownerId,
                incomingCall.peer
              );
            });
            incomingCall.on("close", () => {
              remoteCamStreamsRef.current.delete(ownerId);
              setRemoteCamStreams(
                Object.fromEntries(remoteCamStreamsRef.current)
              );
            });
            incomingCall.answer();
            return;
          }

          // Mix-Minus Audio Call from a direct child
          const childId = incomingCall.peer;
          audioCallsRef.current.set(childId, incomingCall);
          incomingCall.on("stream", (inAudioStream) => {
            audioMixerRef.current?.setNeighborInputStream(
              childId,
              inAudioStream
            );
          });
          incomingCall.on("close", () => {
            audioMixerRef.current?.removeNeighbor(childId);
            audioCallsRef.current.delete(childId);
          });

          const outTrack =
            audioMixerRef.current?.getOrCreateOutputTrack(childId);
          if (outTrack) {
            incomingCall.answer(new MediaStream([outTrack]));
          } else {
            incomingCall.answer();
          }
        });

        peer.on("open", (openedId) => {
          if (cancelled || peerRef.current !== peer) return;
          myPeerIdRef.current = openedId;
          setMyPeerId(openedId);

          myProfileRef.current = {
            ...myProfileRef.current,
            peerId: openedId,
            parentId: asRoot ? null : myProfileRef.current.parentId,
            isMobile: detectIsMobileDevice(),
            screenOn: !!localScreenStreamRef.current,
          };

          rosterRef.current.set(openedId, myProfileRef.current);
          if (localScreenStreamRef.current) {
            activeSharerIdRef.current = openedId;
            setActiveSharerId(openedId);
          }
          refreshRosterState();

          if (!asRoot) {
            const initialTarget =
              session.initialTargetPeerId || getHostPeerId(codeToUse);
            connectToParentNode(initialTarget);
          }
        });
      };

      startPeerNode(
        session.mesaCode,
        session.role === "host" ? "initial-root" : "guest"
      );
    };

    const handleBeforeUnload = () => {
      exitingRef.current = true;
      broadcastToNeighbors({ type: "leave", peerId: myPeerIdRef.current });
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
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      broadcastToNeighbors({ type: "leave", peerId: myPeerIdRef.current });
      voiceProcRef.current?.destroy();
      audioMixerRef.current?.destroy();
      realVideoTrackRef.current?.stop();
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
        const devId = track.getSettings?.()?.deviceId;
        if (devId) {
          selectedInputIdRef.current = devId;
          setSelectedInputId(devId);
        }
        const proc = await createVoiceProcessor(
          track,
          noiseGateRef.current,
          handleSpeakingState
        );
        voiceProcRef.current = proc;
        audioMixerRef.current?.setLocalTrack(proc.outputTrack);
        setMicOn(true);
        syncMyProfile({ micOn: true });
        void refreshAudioDevices(false);
      }
    } catch {
      // Permission denied
    }
  };

  // Toggle Discord-style Noise Suppression + Voice Gate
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

  // Toggle Camera (scales resolution smartly when >3 participants are in the mesa)
  const handleToggleCam = async (overrideFacing?: "user" | "environment") => {
    const targetFacing = overrideFacing || facingMode;
    const turningOn = overrideFacing ? true : !camOn;

    if (!turningOn) {
      if (realVideoTrackRef.current) {
        realVideoTrackRef.current.stop();
        realVideoTrackRef.current = null;
      }
      localCamStreamRef.current = null;
      setLocalCamStream(null);
      closeRelaysForOwner("cam", myPeerIdRef.current);
      setCamOn(false);
      syncMyProfile({ camOn: false });
      return;
    }

    try {
      if (realVideoTrackRef.current) {
        realVideoTrackRef.current.stop();
      }
      const multiGroup = rosterRef.current.size > 3;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: multiGroup ? 640 : 1280 },
          height: { ideal: multiGroup ? 360 : 720 },
          frameRate: { ideal: multiGroup ? 24 : 30 },
          facingMode: targetFacing,
        },
        audio: false,
      });
      const vTrack = stream.getVideoTracks()[0];
      if (vTrack) {
        realVideoTrackRef.current = vTrack;
        const camMedia = new MediaStream([vTrack]);
        localCamStreamRef.current = camMedia;
        setLocalCamStream(camMedia);
        setCamOn(true);
        setPipMinimized(false);
        syncMyProfile({ camOn: true });
        relayVideoToNeighbors(camMedia, "cam", myPeerIdRef.current);

        vTrack.onended = () => {
          localCamStreamRef.current = null;
          setLocalCamStream(null);
          closeRelaysForOwner("cam", myPeerIdRef.current);
          setCamOn(false);
          syncMyProfile({ camOn: false });
        };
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

  // Change Screen Quality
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
    for (const [key, call] of videoRelayCallsRef.current.entries()) {
      if (key.startsWith("screen:")) {
        await tuneScreenSenderParameters(call.peerConnection, preset);
      }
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

      remoteScreenStreamRef.current = null;
      setRemoteScreenStream(null);
      localScreenStreamRef.current = displayStream;
      setLocalScreenStream(displayStream);
      setMyScreenOn(true);

      activeSharerIdRef.current = myPeerIdRef.current;
      setActiveSharerId(myPeerIdRef.current);
      broadcastToNeighbors({
        type: "screen-owner",
        sharerId: myPeerIdRef.current,
      });
      syncMyProfile({ screenOn: true });

      relayVideoToNeighbors(displayStream, "screen", myPeerIdRef.current);
    } catch {
      // User cancelled picker
    }
  };

  const handleToggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await rootRef.current?.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore
    }
  };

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
    broadcastToNeighbors({ type: "leave", peerId: myPeerIdRef.current });
    onExit();
  };

  const handleChangeVoiceVolume = (nextVol: number) => {
    const clamped = Math.max(0, Math.min(200, Math.round(nextVol)));
    setVoiceVolume(clamped);
    voiceVolRef.current = clamped;
    if (clamped > 0) prevVoiceVolRef.current = clamped;
    audioMixerRef.current?.setVoiceVolume(clamped);
    try {
      localStorage.setItem(STORAGE_VOICE_VOL_KEY, String(clamped));
    } catch {
      // Ignore
    }
  };

  const handleChangeStreamVolume = (nextVol: number) => {
    const clamped = Math.max(0, Math.min(200, Math.round(nextVol)));
    setStreamVolume(clamped);
    if (clamped > 0) prevStreamVolRef.current = clamped;
    try {
      localStorage.setItem(STORAGE_STREAM_VOL_KEY, String(clamped));
    } catch {
      // Ignore
    }
  };

  const triggerTouchUsersReveal = useCallback(() => {
    if (menuOpen || volumeOpen) {
      setMenuOpen(false);
      setVolumeOpen(false);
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
  }, [menuOpen, volumeOpen, touchUsersVisible]);

  // Active Screen Stream
  const activeScreenStream =
    activeSharerId === myPeerId ? localScreenStream : remoteScreenStream;
  const anyScreenOn = !!(activeSharerId && activeScreenStream);

  // Build unified participants array (always includes local user even before PeerJS open)
  const participants = useMemo<PeerProfile[]>(() => {
    if (rosterList.length > 0) return rosterList;
    return [
      {
        ...myProfileRef.current,
        peerId: myPeerId,
        micOn,
        camOn,
        screenOn: myScreenOn,
        speaking: mySpeaking,
      },
    ];
  }, [rosterList, myPeerId, micOn, camOn, myScreenOn, mySpeaking]);

  const getCamStreamForPeer = useCallback(
    (pid: string): MediaStream | null => {
      if (pid === myPeerId) return camOn ? localCamStream : null;
      return remoteCamStreams[pid] || null;
    },
    [myPeerId, camOn, localCamStream, remoteCamStreams]
  );

  // Available visual slots during Screen Share: "screen" + `cam:${peerId}` for every active camera
  const availableScreenModeIds = useMemo<StreamSlotId[]>(() => {
    if (!anyScreenOn) return [];
    const list: StreamSlotId[] = ["screen"];
    for (const p of participants) {
      const s = getCamStreamForPeer(p.peerId);
      if (p.camOn && s) {
        list.push(`cam:${p.peerId}`);
      }
    }
    return list;
  }, [anyScreenOn, participants, getCamStreamForPeer]);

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

  // Auto-exit expanded regular camera if that camera turns off or screen share starts
  useEffect(() => {
    if (anyScreenOn) {
      if (expandedCamSlot) setExpandedCamSlot(null);
      return;
    }
    if (expandedCamSlot) {
      const s = getCamStreamForPeer(expandedCamSlot);
      const p = participants.find((x) => x.peerId === expandedCamSlot);
      if (!p || !p.camOn || !s) {
        setExpandedCamSlot(null);
      }
    }
  }, [anyScreenOn, expandedCamSlot, participants, getCamStreamForPeer]);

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

    const targetPeerId = slotId.startsWith("cam:") ? slotId.slice(4) : slotId;
    const peerObj = participants.find((p) => p.peerId === targetPeerId);
    const camStream = getCamStreamForPeer(targetPeerId);
    const isMe = targetPeerId === myPeerId;

    return (
      <div className="relative w-full h-full flex items-center justify-center bg-[#10141c]">
        <StreamVideo
          stream={camStream}
          fit={isMain ? "contain" : "cover"}
          mirror={isMe && facingMode === "user"}
        />
        <span className="absolute bottom-1.5 left-2 px-2 py-0.5 rounded bg-black/65 text-[11px] text-zinc-100 truncate max-w-[85%]">
          {peerObj?.name || "Usuario"}
        </span>
      </div>
    );
  };

  const isSlotSpeaking = (slotId: StreamSlotId): boolean => {
    if (slotId === "screen") return false;
    const pid = slotId.startsWith("cam:") ? slotId.slice(4) : slotId;
    if (pid === myPeerId) return mySpeaking;
    return !!participants.find((p) => p.peerId === pid)?.speaking;
  };

  const pipCornerPosClass: Record<PipCorner, string> = {
    tl: "top-3 left-3",
    tr: "top-3 right-3",
    bl: "bottom-20 left-3",
    br: "bottom-20 right-3",
  };

  const allCamerasOffDuringScreen = anyScreenOn && miniSlots.length === 0;
  const totalUsers = participants.length;
  const activeRegularCams = participants.filter(
    (p) => p.camOn && !!getCamStreamForPeer(p.peerId)
  );

  // Dynamic sizing for 1..10 participants in regular call view
  const getRegularGridClasses = () => {
    if (totalUsers <= 2) {
      return `flex ${
        isPortraitMobile ? "flex-col" : "flex-row"
      } items-center justify-center gap-5 sm:gap-8`;
    }
    if (totalUsers <= 4) {
      return "grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-6 w-full max-w-5xl place-items-center";
    }
    if (totalUsers <= 6) {
      return "grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-5 w-full max-w-6xl place-items-center";
    }
    return "grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 sm:gap-4 w-full max-w-7xl place-items-center";
  };

  const getRegularCamBoxClass = () => {
    if (totalUsers <= 2) {
      if (isPortraitMobile) {
        return activeRegularCams.length === 1
          ? "w-[90vw] max-w-lg aspect-video max-h-[48dvh]"
          : "w-[90vw] max-w-lg aspect-video max-h-[38dvh]";
      }
      return activeRegularCams.length === 1
        ? "w-[70vw] lg:w-[64vw] max-w-4xl aspect-video max-h-[74dvh]"
        : "w-[44vw] max-w-3xl aspect-video max-h-[72dvh]";
    }
    if (totalUsers <= 4) {
      return "w-full max-w-xl aspect-video max-h-[38dvh]";
    }
    if (totalUsers <= 6) {
      return "w-full max-w-sm aspect-video max-h-[30dvh]";
    }
    return "w-full max-w-xs aspect-video max-h-[24dvh]";
  };

  const getRegularAvatarSize = () => {
    if (totalUsers <= 2) {
      return { size: "w-24 h-24 sm:w-28 sm:h-28", icon: "text-4xl sm:text-5xl" };
    }
    if (totalUsers <= 6) {
      return { size: "w-20 h-20 sm:w-24 sm:h-24", icon: "text-3xl sm:text-4xl" };
    }
    return { size: "w-16 h-16 sm:w-20 sm:h-20", icon: "text-2xl sm:text-3xl" };
  };

  const avatarSizing = getRegularAvatarSize();
  const isImmersiveStage = anyScreenOn || !!expandedCamSlot;

  // Reusable Bottom-Center Icon-Only Control Dock (responsive across mobile & desktop)
  const anyPopoverOpen = menuOpen || volumeOpen;
  const closePopovers = () => {
    if (menuOpen) setMenuOpen(false);
    if (volumeOpen) setVolumeOpen(false);
  };

  const activeInputDevice = audioInputs.find(
    (d) => d.deviceId === selectedInputId
  );
  const activeOutputDevice = audioOutputs.find(
    (d) => d.deviceId === selectedOutputId
  );
  const activeInputIsBt = !!(
    activeInputDevice && isBluetoothDeviceLabel(activeInputDevice.label)
  );
  const activeOutputIsBt = !!(
    activeOutputDevice && isBluetoothDeviceLabel(activeOutputDevice.label)
  );
  const anyBtDetected =
    audioInputs.some((d) => isBluetoothDeviceLabel(d.label)) ||
    audioOutputs.some((d) => isBluetoothDeviceLabel(d.label));

  const dockBtnBase =
    "relative w-9 h-9 sm:w-11 sm:h-11 shrink-0 rounded-full flex items-center justify-center transition cursor-pointer";

  const renderBottomIconDock = (autoHideOnImmersive: boolean) => (
    <div
      className={`group/dock fixed bottom-0 inset-x-0 z-50 flex flex-col items-center justify-end pb-3 sm:pb-4 pt-5 px-2 ${
        autoHideOnImmersive &&
        isTouchDevice &&
        !touchUsersVisible &&
        !anyPopoverOpen
          ? "pointer-events-none"
          : ""
      }`}
    >
      {/* Audio Popover: Volume (0%-200%) + Input Devices + Output Devices + Bluetooth */}
      {volumeOpen && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mb-2.5 p-3.5 rounded-2xl border border-zinc-700 bg-[#12161e]/95 backdrop-blur-md shadow-2xl w-[min(92vw,310px)] max-h-[68dvh] overflow-y-auto no-scrollbar space-y-3 text-xs"
        >
          {/* Voice Volume Row */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-zinc-200">
              <button
                type="button"
                onClick={() =>
                  handleChangeVoiceVolume(
                    voiceVolume > 0 ? 0 : prevVoiceVolRef.current || 100
                  )
                }
                title={
                  voiceVolume > 0
                    ? "Silenciar voces"
                    : "Restaurar volumen de voces"
                }
                className="flex items-center gap-1.5 font-medium hover:text-white cursor-pointer"
              >
                <i
                  className={`bi ${
                    voiceVolume === 0
                      ? "bi-volume-mute-fill text-red-400"
                      : "bi-people-fill text-sky-400"
                  } text-sm`}
                />
                <span>Voz de usuarios</span>
              </button>
              <span className="font-mono text-zinc-400">{voiceVolume}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={200}
              step={1}
              value={voiceVolume}
              onChange={(e) => handleChangeVoiceVolume(Number(e.target.value))}
              aria-label="Volumen de voz de los usuarios"
              className="w-full cursor-pointer"
            />
          </div>

          {/* Stream / Transmission Volume Row */}
          <div className="space-y-1.5 pt-2 border-t border-zinc-800/80">
            <div className="flex items-center justify-between text-zinc-200">
              <button
                type="button"
                onClick={() =>
                  handleChangeStreamVolume(
                    streamVolume > 0 ? 0 : prevStreamVolRef.current || 100
                  )
                }
                title={
                  streamVolume > 0
                    ? "Silenciar transmisión"
                    : "Restaurar volumen de transmisión"
                }
                className="flex items-center gap-1.5 font-medium hover:text-white cursor-pointer"
              >
                <i
                  className={`bi ${
                    streamVolume === 0
                      ? "bi-volume-mute-fill text-red-400"
                      : "bi-display text-emerald-400"
                  } text-sm`}
                />
                <span>Transmisión</span>
              </button>
              <span className="font-mono text-zinc-400">{streamVolume}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={200}
              step={1}
              value={streamVolume}
              onChange={(e) => handleChangeStreamVolume(Number(e.target.value))}
              aria-label="Volumen de la transmisión"
              className="w-full cursor-pointer"
            />
          </div>

          {/* Audio Input Devices (Microphone + Bluetooth) */}
          <div className="space-y-1.5 pt-2.5 border-t border-zinc-800/80">
            <div className="flex items-center justify-between text-zinc-400 px-0.5">
              <span className="flex items-center gap-1.5 font-medium text-zinc-300">
                <i className="bi bi-mic text-xs" />
                <span>Entrada de audio</span>
              </span>
              <button
                type="button"
                onClick={() => void refreshAudioDevices(false)}
                title="Buscar dispositivos y Bluetooth"
                className="p-1 rounded hover:bg-zinc-800 text-zinc-400 hover:text-sky-400 transition cursor-pointer"
              >
                <i className="bi bi-arrow-clockwise text-xs" />
              </button>
            </div>

            <div className="space-y-1 max-h-28 overflow-y-auto no-scrollbar">
              {audioInputs.length === 0 ? (
                <div className="px-2.5 py-1.5 rounded-lg bg-zinc-800/60 text-zinc-400">
                  Predeterminado del sistema
                </div>
              ) : (
                audioInputs.map((dev, idx) => {
                  const isBt = isBluetoothDeviceLabel(dev.label);
                  const isSelected =
                    selectedInputId === dev.deviceId ||
                    (selectedInputId === "default" && idx === 0);
                  const cleanLabel =
                    dev.label ||
                    (dev.deviceId === "default"
                      ? "Predeterminado"
                      : `Micrófono ${idx + 1}`);
                  return (
                    <button
                      key={dev.deviceId || idx}
                      type="button"
                      onClick={() => void handleSelectInputDevice(dev.deviceId)}
                      className={`w-full px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left transition cursor-pointer border ${
                        isSelected
                          ? "bg-sky-500/15 border-sky-400/70 text-sky-200 font-medium"
                          : "bg-zinc-800/70 border-zinc-800 hover:bg-zinc-800 text-zinc-300"
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <i
                          className={`bi ${
                            isBt
                              ? "bi-bluetooth text-sky-400"
                              : "bi-mic-fill text-zinc-400"
                          } shrink-0`}
                        />
                        <span className="truncate">{cleanLabel}</span>
                      </span>
                      {isSelected && (
                        <i className="bi bi-check2 text-sky-400 shrink-0" />
                      )}
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Audio Output Devices (Speakers / Headphones / Bluetooth) */}
          <div className="space-y-1.5 pt-2.5 border-t border-zinc-800/80">
            <div className="flex items-center justify-between text-zinc-400 px-0.5">
              <span className="flex items-center gap-1.5 font-medium text-zinc-300">
                <i className="bi bi-headphones text-xs" />
                <span>Salida de audio</span>
              </span>
              {anyBtDetected && (
                <span className="flex items-center gap-1 text-[11px] text-sky-400">
                  <i className="bi bi-bluetooth" />
                  <span>Bluetooth</span>
                </span>
              )}
            </div>

            {supportsOutputSelection && audioOutputs.length > 0 ? (
              <div className="space-y-1 max-h-28 overflow-y-auto no-scrollbar">
                {audioOutputs.map((dev, idx) => {
                  const isBt = isBluetoothDeviceLabel(dev.label);
                  const isSelected =
                    selectedOutputId === dev.deviceId ||
                    (selectedOutputId === "default" && idx === 0);
                  const cleanLabel =
                    dev.label ||
                    (dev.deviceId === "default"
                      ? "Predeterminado"
                      : `Altavoz ${idx + 1}`);
                  return (
                    <button
                      key={dev.deviceId || idx}
                      type="button"
                      onClick={() =>
                        void handleSelectOutputDevice(dev.deviceId)
                      }
                      className={`w-full px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-left transition cursor-pointer border ${
                        isSelected
                          ? "bg-sky-500/15 border-sky-400/70 text-sky-200 font-medium"
                          : "bg-zinc-800/70 border-zinc-800 hover:bg-zinc-800 text-zinc-300"
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <i
                          className={`bi ${
                            isBt
                              ? "bi-bluetooth text-sky-400"
                              : "bi-volume-up-fill text-zinc-400"
                          } shrink-0`}
                        />
                        <span className="truncate">{cleanLabel}</span>
                      </span>
                      {isSelected && (
                        <i className="bi bi-check2 text-sky-400 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="px-2.5 py-2 rounded-xl bg-zinc-800/60 border border-zinc-800 flex items-center gap-2 text-zinc-300">
                <i
                  className={`bi ${
                    activeInputIsBt || anyBtDetected
                      ? "bi-bluetooth text-sky-400"
                      : "bi-phone text-zinc-400"
                  } shrink-0`}
                />
                <span className="leading-snug">
                  {activeInputIsBt || anyBtDetected
                    ? "Audio enrutado al Bluetooth conectado"
                    : "Salida automática del dispositivo / Bluetooth"}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Compact Quality Popover above sliders icon */}
      {menuOpen && canShareScreen && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="mb-2.5 p-2 rounded-2xl border border-zinc-700 bg-[#12161e]/95 backdrop-blur-md shadow-2xl grid grid-cols-2 gap-1.5 w-[min(90vw,230px)]"
        >
          {SCREEN_QUALITY_PRESETS.map((preset) => {
            const active = screenQuality === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  void handleChangeScreenQuality(preset.id);
                  setMenuOpen(false);
                }}
                className={`px-2.5 py-1.5 rounded-xl text-xs font-medium transition cursor-pointer border ${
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
      )}

      {/* Icon-Only Responsive Pill Bar (fits phones & desktop identically without clipping) */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex items-center gap-1.5 sm:gap-2.5 px-2.5 sm:px-3.5 py-1.5 sm:py-2 max-w-[calc(100vw-16px)] overflow-x-auto no-scrollbar rounded-full border border-zinc-700/90 bg-[#12161e]/95 backdrop-blur-md shadow-2xl transition-opacity duration-200 ${
          !autoHideOnImmersive || anyPopoverOpen
            ? "opacity-100"
            : isTouchDevice
            ? touchUsersVisible
              ? "opacity-100"
              : "opacity-0"
            : "opacity-0 group-hover/dock:opacity-100"
        }`}
      >
        {/* 1. Microphone */}
        <button
          type="button"
          onClick={handleToggleMic}
          title={micOn ? "Silenciar micrófono" : "Activar micrófono"}
          aria-label={micOn ? "Silenciar micrófono" : "Activar micrófono"}
          className={`${dockBtnBase} ${
            micOn
              ? "bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
              : "bg-red-500/20 border border-red-500/50 text-red-400 hover:bg-red-500/30"
          }`}
        >
          <i
            className={`bi ${
              micOn ? "bi-mic-fill" : "bi-mic-mute-fill"
            } text-sm sm:text-lg`}
          />
          {activeInputIsBt && (
            <span className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-sky-500 text-zinc-950 flex items-center justify-center shadow">
              <i className="bi bi-bluetooth text-[9px]" />
            </span>
          )}
        </button>

        {/* 2. Noise Suppression (Discord Voice Gate) */}
        <button
          type="button"
          onClick={handleToggleNoiseGate}
          title={
            noiseGateOn
              ? "Supresión de ruido: Activa"
              : "Supresión de ruido: Desactivada"
          }
          aria-label="Supresión de ruido"
          className={`${dockBtnBase} ${
            noiseGateOn
              ? "bg-emerald-500/20 border border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/30"
              : "bg-zinc-800 hover:bg-zinc-700 text-zinc-400"
          }`}
        >
          <i className="bi bi-soundwave text-sm sm:text-lg" />
        </button>

        {/* 2b. Audio Settings: Volume + Input/Output + Bluetooth */}
        <button
          type="button"
          onClick={() => {
            setMenuOpen(false);
            setVolumeOpen((prev) => {
              const next = !prev;
              if (next) void refreshAudioDevices(false);
              return next;
            });
          }}
          title="Volumen y dispositivos de entrada/salida (Bluetooth)"
          aria-label="Volumen y dispositivos de audio"
          className={`${dockBtnBase} ${
            volumeOpen
              ? "bg-zinc-100 text-zinc-950"
              : voiceVolume === 0 && streamVolume === 0
              ? "bg-red-500/20 border border-red-500/50 text-red-400"
              : "bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
          }`}
        >
          <i
            className={`bi ${
              voiceVolume === 0 && streamVolume === 0
                ? "bi-volume-mute-fill"
                : voiceVolume < 50
                ? "bi-volume-down-fill"
                : "bi-volume-up-fill"
            } text-sm sm:text-lg`}
          />
          {activeOutputIsBt && (
            <span className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-sky-500 text-zinc-950 flex items-center justify-center shadow">
              <i className="bi bi-bluetooth text-[9px]" />
            </span>
          )}
        </button>

        {/* 3. Camera */}
        <button
          type="button"
          onClick={() => handleToggleCam()}
          title={camOn ? "Apagar cámara" : "Encender cámara"}
          aria-label={camOn ? "Apagar cámara" : "Encender cámara"}
          className={`${dockBtnBase} ${
            camOn
              ? "bg-sky-500 text-zinc-950 hover:bg-sky-400"
              : "bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
          }`}
        >
          <i
            className={`bi ${
              camOn ? "bi-camera-video-fill" : "bi-camera-video-off-fill"
            } text-sm sm:text-lg`}
          />
        </button>

        {/* Mobile Flip Camera (only when touch + camOn) */}
        {isTouchDevice && camOn && (
          <button
            type="button"
            onClick={handleFlipMobileCamera}
            title="Girar cámara"
            aria-label="Girar cámara"
            className={`${dockBtnBase} bg-zinc-800 hover:bg-zinc-700 text-zinc-100`}
          >
            <i className="bi bi-arrow-repeat text-sm sm:text-lg" />
          </button>
        )}

        {/* 4. Screen Share + 5. Quality Sliders (PC) */}
        {canShareScreen && (
          <>
            <button
              type="button"
              onClick={handleToggleScreenShare}
              title={
                myScreenOn ? "Dejar de compartir pantalla" : "Compartir pantalla"
              }
              aria-label={
                myScreenOn ? "Dejar de compartir pantalla" : "Compartir pantalla"
              }
              className={`${dockBtnBase} ${
                myScreenOn
                  ? "bg-emerald-400 text-zinc-950 hover:bg-emerald-300"
                  : "bg-zinc-800 hover:bg-zinc-700 text-zinc-100"
              }`}
            >
              <i className="bi bi-display text-sm sm:text-lg" />
            </button>

            <button
              type="button"
              onClick={() => {
                setVolumeOpen(false);
                setMenuOpen((prev) => !prev);
              }}
              title={`Calidad de transmisión (${
                getQualityPreset(screenQuality).label
              })`}
              aria-label="Calidad de transmisión"
              className={`${dockBtnBase} ${
                menuOpen
                  ? "bg-zinc-100 text-zinc-950"
                  : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
              }`}
            >
              <i className="bi bi-sliders text-sm sm:text-lg" />
            </button>
          </>
        )}

        {/* 6. Copy # Mesa */}
        <button
          type="button"
          onClick={handleCopyMesa}
          title={`Mesa #${mesaCode} (${totalUsers}/${MAX_MESA_USERS}) · Copiar código`}
          aria-label="Copiar número de mesa"
          className={`${dockBtnBase} ${
            copiedCode
              ? "bg-emerald-500/20 border border-emerald-400/60 text-emerald-400"
              : "bg-zinc-800 hover:bg-zinc-700 text-zinc-200"
          }`}
        >
          <i
            className={`bi ${
              copiedCode ? "bi-check2" : "bi-clipboard"
            } text-sm sm:text-lg`}
          />
        </button>

        {/* 7. Fullscreen */}
        <button
          type="button"
          onClick={handleToggleFullscreen}
          title={
            isFullscreen ? "Salir de pantalla completa" : "Pantalla completa"
          }
          aria-label="Pantalla completa"
          className={`${dockBtnBase} bg-zinc-800 hover:bg-zinc-700 text-zinc-200`}
        >
          <i
            className={`bi ${
              isFullscreen ? "bi-fullscreen-exit" : "bi-fullscreen"
            } text-xs sm:text-base`}
          />
        </button>

        {/* 8. Leave Mesa */}
        <button
          type="button"
          onClick={handleLeave}
          title="Salir de la mesa"
          aria-label="Salir de la mesa"
          className={`${dockBtnBase} bg-red-500/90 hover:bg-red-500 text-white`}
        >
          <i className="bi bi-telephone-x-fill text-xs sm:text-base" />
        </button>
      </div>
    </div>
  );

  return (
    <div
      ref={rootRef}
      className="relative w-full h-dvh bg-[#0b0d11] text-zinc-100 overflow-hidden select-none"
    >
      {/* Persistent Screen System Audio Output (Mix-Minus Voice plays via TreeAudioMixer) */}
      <StreamAudio
        stream={remoteScreenStream}
        volumePct={streamVolume}
        sinkId={selectedOutputId}
      />

      {/* Top Floating Toast when # Mesa is copied */}
      {copiedCode && (
        <div
          role="status"
          className="fixed top-5 inset-x-0 mx-auto w-fit max-w-[90vw] z-50 px-4 py-2 rounded-full border border-emerald-400/80 bg-[#141820]/95 text-emerald-400 text-xs sm:text-sm font-semibold shadow-2xl flex items-center gap-2 pointer-events-none"
        >
          <i className="bi bi-check2-circle text-base shrink-0" />
          <span className="truncate"># de mesa copiada ({mesaCode})</span>
        </div>
      )}

      {/* Top Floating Toast when Bluetooth connects automatically */}
      {btToast && !copiedCode && (
        <div
          role="status"
          className="fixed top-5 inset-x-0 mx-auto w-fit max-w-[90vw] z-50 px-4 py-2 rounded-full border border-sky-400/80 bg-[#141820]/95 text-sky-300 text-xs sm:text-sm font-semibold shadow-2xl flex items-center gap-2 pointer-events-none"
        >
          <i className="bi bi-bluetooth text-base shrink-0" />
          <span className="truncate">{btToast}</span>
        </div>
      )}

      {/* Bottom-Center Icon-Only Control Dock */}
      {!requestingPerms && renderBottomIconDock(isImmersiveStage)}

      {/* Main Content Stage */}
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
      ) : !anyScreenOn && expandedCamSlot ? (
        /* ==================== MODE A-EXPANDED: FULLSCREEN SINGLE CAMERA ==================== */
        <div
          onClick={() => {
            closePopovers();
          }}
          className="group/exp relative w-full h-full bg-[#07090c]"
        >
          <PinchZoomStage
            enableZoom={isTouchDevice}
            onTapStage={() => {
              if (isTouchDevice) {
                triggerTouchUsersReveal();
              } else {
                closePopovers();
              }
            }}
          >
            {renderSlotVisual(`cam:${expandedCamSlot}`, true)}
          </PinchZoomStage>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setExpandedCamSlot(null);
            }}
            title="Reducir cámara"
            aria-label="Reducir cámara"
            className={`fixed top-4 left-4 z-40 w-10 h-10 rounded-full border border-zinc-700 bg-[#141820]/90 hover:bg-zinc-800 text-zinc-100 shadow-xl flex items-center justify-center cursor-pointer transition ${
              isTouchDevice
                ? "opacity-100"
                : "opacity-0 group-hover/exp:opacity-100 focus:opacity-100"
            }`}
          >
            <i className="bi bi-arrows-angle-contract text-sm" />
          </button>

          {/* Other active cameras as swap strip, or hover/tap avatars if no other camera is ON */}
          {activeRegularCams.filter((p) => p.peerId !== expandedCamSlot)
            .length > 0 ? (
            <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2.5 max-w-[92vw] overflow-x-auto px-2 py-1">
              {activeRegularCams
                .filter((p) => p.peerId !== expandedCamSlot)
                .map((p) => {
                  const spk = p.peerId === myPeerId ? mySpeaking : p.speaking;
                  return (
                    <button
                      key={p.peerId}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpandedCamSlot(p.peerId);
                      }}
                      className={`relative w-36 h-22 sm:w-44 sm:h-26 shrink-0 rounded-xl overflow-hidden bg-[#141820] shadow-2xl cursor-pointer transition hover:scale-105 ${
                        spk
                          ? "border-2 border-emerald-400"
                          : "border-2 border-zinc-200"
                      }`}
                    >
                      {renderSlotVisual(`cam:${p.peerId}`, false)}
                    </button>
                  );
                })}
            </div>
          ) : (
            <div
              className={`group/bottom fixed bottom-18 inset-x-0 mx-auto w-fit max-w-[92vw] h-16 z-30 flex items-end justify-center pb-2 ${
                isTouchDevice && !touchUsersVisible ? "pointer-events-none" : ""
              }`}
            >
              <div
                className={`flex items-center gap-3 px-4 py-2 rounded-full border border-zinc-700/80 bg-[#12161e]/90 backdrop-blur-md shadow-2xl overflow-x-auto max-w-[90vw] transition-opacity duration-200 ${
                  isTouchDevice
                    ? touchUsersVisible
                      ? "opacity-100"
                      : "opacity-0"
                    : "opacity-0 group-hover/bottom:opacity-100"
                }`}
              >
                {participants.map((p) => {
                  const spk = p.peerId === myPeerId ? mySpeaking : p.speaking;
                  return (
                    <UserAvatar
                      key={p.peerId}
                      avatar={p.avatar}
                      name={p.name}
                      speaking={spk}
                      sizeClass="w-10 h-10"
                      iconSizeClass="text-base"
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      ) : !anyScreenOn ? (
        /* ==================== MODE A: REGULAR CALL (1 TO 10 USERS) ==================== */
        <div
          onClick={() => {
            closePopovers();
          }}
          className="w-full h-full flex items-center justify-center p-4 sm:p-8 pb-22 sm:pb-24 overflow-y-auto"
        >
          <div className={getRegularGridClasses()}>
            {participants.map((p) => {
              const isMe = p.peerId === myPeerId;
              const spk = isMe ? mySpeaking : p.speaking;
              const pMicOn = isMe ? micOn : p.micOn;
              const cStream = getCamStreamForPeer(p.peerId);
              const hasCam = p.camOn && !!cStream;

              return (
                <div
                  key={p.peerId}
                  className="flex flex-col items-center gap-2 min-w-0 w-full sm:w-auto"
                >
                  {hasCam ? (
                    <div
                      onDoubleClick={() => setExpandedCamSlot(p.peerId)}
                      className={`group/cam relative ${getRegularCamBoxClass()} rounded-2xl overflow-hidden bg-[#141820] shadow-2xl transition-all ${
                        spk
                          ? "border-2 border-emerald-400 ring-4 ring-emerald-500/20"
                          : "border-2 border-zinc-300"
                      }`}
                    >
                      <StreamVideo
                        stream={cStream}
                        fit="cover"
                        mirror={isMe && facingMode === "user"}
                      />
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedCamSlot(p.peerId);
                        }}
                        title="Hacer más grande la cámara"
                        aria-label="Hacer más grande la cámara"
                        className={`absolute top-2.5 right-2.5 z-20 w-8 h-8 sm:w-9 sm:h-9 rounded-xl border border-zinc-600/80 bg-black/65 hover:bg-black/85 text-zinc-100 flex items-center justify-center shadow-lg cursor-pointer transition ${
                          isTouchDevice
                            ? "opacity-100"
                            : "opacity-0 group-hover/cam:opacity-100 focus:opacity-100"
                        }`}
                      >
                        <i className="bi bi-arrows-angle-expand text-xs sm:text-sm" />
                      </button>
                    </div>
                  ) : (
                    <UserAvatar
                      avatar={p.avatar}
                      name={p.name}
                      speaking={spk}
                      sizeClass={avatarSizing.size}
                      iconSizeClass={avatarSizing.icon}
                    />
                  )}
                  <div className="flex items-center gap-1.5 text-xs sm:text-sm font-medium text-zinc-200 max-w-full">
                    <span className="truncate max-w-[150px]">{p.name}</span>
                    {!pMicOn && (
                      <i className="bi bi-mic-mute-fill text-red-400 text-xs shrink-0" />
                    )}
                  </div>
                </div>
              );
            })}

            {/* Clickable Invite / Copy Mesa Tile when alone in the mesa */}
            {totalUsers === 1 && (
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
        </div>
      ) : allCamerasOffDuringScreen ? (
        /* ==================== MODE B: SCREEN SHARE + ALL CAMERAS OFF (1..10 AVATARS ON HOVER/TAP) ==================== */
        <div className="relative w-full h-full bg-[#07090c]">
          <PinchZoomStage
            enableZoom={isTouchDevice}
            onTapStage={() => {
              if (isTouchDevice) {
                triggerTouchUsersReveal();
              } else {
                closePopovers();
              }
            }}
          >
            {renderSlotVisual("screen", true)}
          </PinchZoomStage>

          <div
            className={`group/bottom fixed bottom-18 inset-x-0 mx-auto w-fit max-w-[94vw] min-w-[240px] h-16 z-30 flex items-end justify-center pb-2 ${
              isTouchDevice && !touchUsersVisible ? "pointer-events-none" : ""
            }`}
          >
            <div
              className={`flex items-center gap-3 px-4 py-2 rounded-full border border-zinc-700/80 bg-[#12161e]/90 backdrop-blur-md shadow-2xl overflow-x-auto max-w-[92vw] transition-opacity duration-200 ${
                isTouchDevice
                  ? touchUsersVisible
                    ? "opacity-100"
                    : "opacity-0"
                  : "opacity-0 group-hover/bottom:opacity-100"
              }`}
            >
              {participants.map((p) => {
                const spk = p.peerId === myPeerId ? mySpeaking : p.speaking;
                return (
                  <UserAvatar
                    key={p.peerId}
                    avatar={p.avatar}
                    name={p.name}
                    speaking={spk}
                    sizeClass="w-10 h-10"
                    iconSizeClass="text-base"
                  />
                );
              })}
            </div>
          </div>
        </div>
      ) : isPortraitMobile ? (
        /* ==================== MODE C1: PORTRAIT MOBILE SCREEN SHARE + ACTIVE CAMERAS ==================== */
        <div
          onClick={() => {
            if (isTouchDevice) {
              triggerTouchUsersReveal();
            } else {
              closePopovers();
            }
          }}
          className="w-full h-full flex flex-col justify-between bg-[#07090c] p-2.5 pb-18 gap-2.5"
        >
          <div
            className={`relative flex-1 min-h-0 w-full rounded-xl overflow-hidden bg-[#0b0d11] ${
              isSlotSpeaking(mainSlot)
                ? "border-2 border-emerald-400"
                : "border border-zinc-800"
            }`}
          >
            <PinchZoomStage
              enableZoom={mainSlot === "screen"}
              onTapStage={() => {
                if (isTouchDevice) {
                  triggerTouchUsersReveal();
                } else {
                  closePopovers();
                }
              }}
            >
              {renderSlotVisual(mainSlot, true)}
            </PinchZoomStage>
          </div>

          <div className="w-full h-28 shrink-0 flex items-center justify-center gap-2.5 overflow-x-auto px-1">
            {miniSlots.map((slotId, idx) => (
              <button
                key={slotId}
                type="button"
                onClick={() => handleSwapSlot(idx)}
                className={`relative w-36 shrink-0 h-full rounded-xl overflow-hidden bg-[#141820] shadow-lg cursor-pointer transition active:scale-95 ${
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
        /* ==================== MODE C2: MOBILE LANDSCAPE / FULLSCREEN + FLOATING PIP ==================== */
        <div
          onClick={() => {
            if (isTouchDevice) {
              triggerTouchUsersReveal();
            } else {
              closePopovers();
            }
          }}
          className="relative w-full h-full bg-[#07090c]"
        >
          <PinchZoomStage
            enableZoom={mainSlot === "screen"}
            onTapStage={() => {
              if (isTouchDevice) {
                triggerTouchUsersReveal();
              } else {
                closePopovers();
              }
            }}
          >
            {renderSlotVisual(mainSlot, true)}
          </PinchZoomStage>

          {pipMinimized ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setPipMinimized(false);
              }}
              title="Mostrar cámaras"
              aria-label="Mostrar cámaras"
              className={`fixed ${pipCornerPosClass[pipCorner]} z-30 w-10 h-10 rounded-full border border-zinc-700 bg-[#12161e]/95 text-zinc-100 shadow-xl flex items-center justify-center cursor-pointer`}
            >
              <i className="bi bi-eye text-base" />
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
              className={`fixed ${pipCornerPosClass[pipCorner]} z-30 flex items-center gap-2 p-1.5 rounded-2xl border border-zinc-700 bg-[#10141c]/95 backdrop-blur-md shadow-2xl max-w-[82vw] overflow-x-auto`}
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
                  className={`relative w-28 h-18 shrink-0 rounded-xl overflow-hidden bg-[#141820] cursor-pointer transition ${
                    isSlotSpeaking(slotId)
                      ? "border-2 border-emerald-400"
                      : "border-2 border-zinc-300"
                  }`}
                >
                  {renderSlotVisual(slotId, false)}
                </button>
              ))}

              <div className="flex flex-col gap-1.5 px-0.5 shrink-0">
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
            closePopovers();
          }}
          className="relative w-full h-full bg-[#07090c]"
        >
          <div className="w-full h-full">
            {renderSlotVisual(mainSlot, true)}
          </div>

          {pipMinimized ? (
            <button
              type="button"
              onClick={() => setPipMinimized(false)}
              title="Mostrar miniaturas"
              aria-label="Mostrar miniaturas"
              className="fixed bottom-20 left-1/2 -translate-x-1/2 z-30 w-10 h-10 rounded-full border border-zinc-700 bg-[#12161e]/95 hover:bg-zinc-800 text-zinc-100 shadow-xl flex items-center justify-center cursor-pointer transition"
            >
              <i className="bi bi-eye text-base" />
            </button>
          ) : (
            <div className="fixed bottom-20 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 max-w-[94vw] overflow-x-auto px-2 py-1">
              {miniSlots.map((slotId, idx) => (
                <button
                  key={slotId}
                  type="button"
                  onClick={() => handleSwapSlot(idx)}
                  title="Haz clic para intercambiar con la pantalla principal"
                  className={`relative w-40 h-26 shrink-0 rounded-xl overflow-hidden bg-[#141820] shadow-2xl cursor-pointer transition transform hover:scale-105 ${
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
                className="w-8 h-8 shrink-0 rounded-full border border-zinc-700 bg-[#141820]/90 hover:bg-zinc-800 text-zinc-300 flex items-center justify-center shadow-lg cursor-pointer transition"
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
