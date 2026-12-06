export interface PeerProfile {
  name: string;
  avatar: string | null;
  micOn: boolean;
  camOn: boolean;
  screenOn: boolean;
  speaking: boolean;
}

export type DataPacket =
  | { type: "profile"; payload: PeerProfile }
  | { type: "speaking"; speaking: boolean }
  | { type: "screen-stopped" }
  | { type: "room-full" }
  | { type: "leave" };

export interface ActiveSession {
  mesaCode: string;
  role: "host" | "guest";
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
