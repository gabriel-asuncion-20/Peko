"use client";

import React, { useEffect, useRef, useState } from "react";
import AvatarCropModal from "./AvatarCropModal";
import UserAvatar from "./UserAvatar";
import {
  ActiveSession,
  generateDefaultAnonName,
  generateMesaCode,
  getHostPeerId,
} from "@/types/peko";

interface EntryScreenProps {
  onStartSession: (session: ActiveSession) => void;
  initialError?: string | null;
}

const STORAGE_AVATAR_KEY = "peko_user_avatar_v1";

export default function EntryScreen({
  onStartSession,
  initialError = null,
}: EntryScreenProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [nameInput, setNameInput] = useState("");
  const [mesaInput, setMesaInput] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [rawUploadSrc, setRawUploadSrc] = useState<string | null>(null);

  const [checkingMesa, setCheckingMesa] = useState(false);
  const [creatingMesa, setCreatingMesa] = useState(false);
  const [toastError, setToastError] = useState<string | null>(initialError);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    try {
      const savedAvatar = localStorage.getItem(STORAGE_AVATAR_KEY);
      if (savedAvatar) setAvatar(savedAvatar);
    } catch {
      // Ignore storage access errors
    }
  }, []);

  useEffect(() => {
    if (initialError) {
      showError(initialError);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialError]);

  const showError = (msg: string) => {
    setToastError(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastError(null);
    }, 3400);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      showError("Selecciona un archivo de imagen válido");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setRawUploadSrc(reader.result);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  };

  const handleCropApply = (croppedDataUrl: string) => {
    setAvatar(croppedDataUrl);
    setRawUploadSrc(null);
    try {
      localStorage.setItem(STORAGE_AVATAR_KEY, croppedDataUrl);
    } catch {
      // Ignore quota errors
    }
  };

  const handleClearAvatar = (e: React.MouseEvent) => {
    e.stopPropagation();
    setAvatar(null);
    try {
      localStorage.removeItem(STORAGE_AVATAR_KEY);
    } catch {
      // Ignore
    }
  };

  const resolveFinalName = (): string => {
    const trimmed = nameInput.trim();
    return trimmed.length > 0 ? trimmed : generateDefaultAnonName();
  };

  const handleCreateMesa = () => {
    if (creatingMesa || checkingMesa) return;
    setCreatingMesa(true);
    const code = generateMesaCode();
    const userName = resolveFinalName();
    onStartSession({
      mesaCode: code,
      role: "host",
      userName,
      avatar,
    });
  };

  type ProbeOutcome =
    | { status: "ok"; targetPeerId: string }
    | { status: "full" }
    | { status: "invalid" };

  const probeOnce = async (code: string): Promise<ProbeOutcome> => {
    const { Peer } = await import("peerjs");
    return new Promise<ProbeOutcome>((resolve) => {
      let settled = false;
      const peer = new Peer({
        debug: 0,
      });

      const finish = (outcome: ProbeOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          peer.destroy();
        } catch {
          // Ignore
        }
        resolve(outcome);
      };

      const timer = setTimeout(() => {
        finish({ status: "invalid" });
      }, 4000);

      peer.on("error", () => {
        finish({ status: "invalid" });
      });

      peer.on("open", () => {
        const hostId = getHostPeerId(code);
        const conn = peer.connect(hostId, {
          reliable: true,
          metadata: { probe: true },
        });

        conn.on("data", (data) => {
          const pkt = data as {
            type?: string;
            status?: string;
            targetPeerId?: string;
          } | null;
          if (!pkt) return;
          if (
            pkt.type === "room-full" ||
            (pkt.type === "probe-result" && pkt.status === "full")
          ) {
            finish({ status: "full" });
            return;
          }
          if (
            pkt.type === "probe-result" &&
            pkt.status === "ok" &&
            pkt.targetPeerId
          ) {
            finish({ status: "ok", targetPeerId: pkt.targetPeerId });
          }
        });

        conn.on("error", () => {
          finish({ status: "invalid" });
        });
      });
    });
  };

  const probeMesaStatus = async (code: string): Promise<ProbeOutcome> => {
    const firstTry = await probeOnce(code);
    if (firstTry.status !== "invalid") return firstTry;
    // Brief retry in case the remaining participant is mid-takeover after previous host left
    await new Promise((r) => setTimeout(r, 650));
    return probeOnce(code);
  };

  const handleJoinMesa = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (checkingMesa || creatingMesa) return;

    const cleanCode = mesaInput.replace(/^#/, "").trim();
    if (!/^\d{3,6}$/.test(cleanCode)) {
      showError("El número de mesa es inválido");
      return;
    }

    setCheckingMesa(true);
    const probe = await probeMesaStatus(cleanCode);
    setCheckingMesa(false);

    if (probe.status === "full") {
      showError("Esta mesa está llena");
      return;
    }

    if (probe.status !== "ok") {
      showError("El número de mesa es inválido");
      return;
    }

    const userName = resolveFinalName();
    onStartSession({
      mesaCode: cleanCode,
      role: "guest",
      initialTargetPeerId: probe.targetPeerId,
      userName,
      avatar,
    });
  };

  return (
    <main className="relative min-h-dvh w-full flex flex-col items-center justify-center p-5 bg-[#0b0d11] overflow-hidden select-none">
      {/* Top Floating Invalid Mesa Toast Notification */}
      {toastError && (
        <div
          role="alert"
          className="fixed top-5 inset-x-0 mx-auto w-fit max-w-[92vw] z-40 px-4 py-2.5 rounded-full border-2 border-red-500/90 bg-[#151921] text-red-400 text-xs sm:text-sm font-semibold shadow-xl flex items-center gap-2 animate-fade-in"
        >
          <i className="bi bi-exclamation-triangle-fill text-red-400" />
          <span>{toastError}</span>
        </div>
      )}

      {/* Centered Entry Column matching user's sketch */}
      <div className="w-full max-w-[280px] flex flex-col items-center gap-4">
        {/* Optional Profile Photo Circle */}
        <div className="relative group">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title="Opcional: subir foto de perfil"
            className="relative rounded-full focus:outline-none cursor-pointer group"
          >
            <UserAvatar
              avatar={avatar}
              name={nameInput.trim() || "Perfil"}
              sizeClass="w-24 h-24 sm:w-28 sm:h-28"
              iconSizeClass="text-4xl sm:text-5xl"
            />
            <div className="absolute inset-0 rounded-full bg-black/60 opacity-0 group-hover:opacity-100 active:opacity-100 transition-opacity flex flex-col items-center justify-center gap-1 text-zinc-100">
              <i className="bi bi-camera-fill text-lg" />
              <span className="text-xs font-medium">Subir foto</span>
            </div>
          </button>

          {avatar && (
            <button
              type="button"
              onClick={handleClearAvatar}
              title="Quitar foto de perfil"
              aria-label="Quitar foto de perfil"
              className="absolute -top-1 -right-1 w-7 h-7 rounded-full border border-zinc-700 bg-[#151921] text-zinc-300 hover:text-white hover:border-zinc-400 flex items-center justify-center shadow cursor-pointer"
            >
              <i className="bi bi-x text-base" />
            </button>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={handleFileChange}
            className="hidden"
          />
        </div>

        {/* NOMBRE Pill Input */}
        <input
          type="text"
          maxLength={22}
          value={nameInput}
          onChange={(e) => setNameInput(e.target.value)}
          placeholder="NOMBRE"
          aria-label="Nombre de usuario (opcional)"
          className="w-full py-2.5 px-5 rounded-full border-2 border-zinc-200 bg-[#141820] text-center text-sm font-medium text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-sky-400 transition"
        />

        {/* Crear mesa Pill Button */}
        <button
          type="button"
          onClick={handleCreateMesa}
          disabled={creatingMesa || checkingMesa}
          className="w-44 py-2.5 px-5 rounded-full border-2 border-zinc-200 bg-zinc-100 text-zinc-950 hover:bg-white disabled:opacity-50 text-center text-sm font-semibold transition cursor-pointer"
        >
          {creatingMesa ? "Creando..." : "Crear mesa"}
        </button>

        {/* # Mesa Pill Input + Entrar Button below */}
        <form
          onSubmit={handleJoinMesa}
          className="w-full flex flex-col items-center gap-3 pt-1"
        >
          <input
            type="text"
            inputMode="numeric"
            maxLength={8}
            value={mesaInput}
            onChange={(e) => setMesaInput(e.target.value)}
            placeholder="# Mesa"
            aria-label="Número de mesa"
            className="w-full py-2.5 px-5 rounded-full border-2 border-zinc-600 bg-[#141820] text-center text-sm font-medium text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-200 transition"
          />

          <button
            type="submit"
            disabled={checkingMesa || creatingMesa}
            className="w-36 py-2 px-5 rounded-full border-2 border-zinc-300 bg-[#141820] hover:bg-zinc-800 disabled:opacity-50 text-zinc-100 text-center text-sm font-semibold transition cursor-pointer flex items-center justify-center gap-2"
          >
            {checkingMesa ? (
              <>
                <span className="w-3.5 h-3.5 rounded-full border-2 border-zinc-400 border-t-transparent animate-spin" />
                <span>Verificando</span>
              </>
            ) : (
              <span>Entrar</span>
            )}
          </button>
        </form>
      </div>

      {/* Optional Photo Cropper Modal */}
      {rawUploadSrc && (
        <AvatarCropModal
          imageSrc={rawUploadSrc}
          onCancel={() => setRawUploadSrc(null)}
          onApply={handleCropApply}
        />
      )}
    </main>
  );
}
