export const MAX_MESA_USERS = 10;
export const MAX_ROOT_CHILDREN = 3;
export const MAX_SUBHOST_CHILDREN = 3;

export interface PeerProfile {
  peerId: string;
  parentId: string | null;
  joinedAt: number;
  isMobile: boolean;
  name: string;
  avatar: string | null;
  micOn: boolean;
  camOn: boolean;
  screenOn: boolean;
  speaking: boolean;
}

export type ProbeResultPacket =
  | { type: "probe-result"; status: "ok"; targetPeerId: string }
  | { type: "probe-result"; status: "full" };

export type DataPacket =
  | ProbeResultPacket
  | { type: "join-request"; profile: PeerProfile }
  | { type: "join-accepted"; roster: PeerProfile[]; activeSharerId: string | null }
  | { type: "redirect"; targetPeerId: string }
  | { type: "room-full" }
  | { type: "roster-sync"; roster: PeerProfile[]; activeSharerId: string | null }
  | { type: "peer-upsert"; profile: PeerProfile }
  | { type: "peer-speaking"; peerId: string; speaking: boolean }
  | { type: "peers-removed"; peerIds: string[] }
  | { type: "screen-owner"; sharerId: string | null }
  | { type: "leave"; peerId: string };

export interface ActiveSession {
  mesaCode: string;
  role: "host" | "guest";
  initialTargetPeerId?: string;
  userName: string;
  avatar: string | null;
}

export const PEER_PREFIX = "peko-mesa-v1-";

export function getHostPeerId(code: string): string {
  return `${PEER_PREFIX}${code.trim()}`;
}

export function generateDefaultAnonName(): string {
  const num = Math.floor(10 + Math.random() * 90);
  return `anonimo${num}`;
}

export function generateMesaCode(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}
