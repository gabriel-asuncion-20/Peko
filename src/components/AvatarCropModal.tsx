"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";

interface AvatarCropModalProps {
  imageSrc: string;
  onCancel: () => void;
  onApply: (croppedDataUrl: string) => void;
}

export default function AvatarCropModal({
  imageSrc,
  onCancel,
  onApply,
}: AvatarCropModalProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [cropSize, setCropSize] = useState(260);
  const [natSize, setNatSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState(100); // 100 to 300 (%)
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const dragStartRef = useRef({
    pointerX: 0,
    pointerY: 0,
    panX: 0,
    panY: 0,
  });

  useEffect(() => {
    const updateBox = () => {
      const vw = window.innerWidth;
      setCropSize(vw < 420 ? Math.min(250, vw - 64) : 290);
    };
    updateBox();
    window.addEventListener("resize", updateBox);
    return () => window.removeEventListener("resize", updateBox);
  }, []);

  const getBaseFitScale = useCallback(
    (nw: number, nh: number, box: number) => {
      return box / Math.min(nw, nh);
    },
    []
  );

  const clampPan = useCallback(
    (x: number, y: number, z: number, nw: number, nh: number, box: number) => {
      const fit = getBaseFitScale(nw, nh, box);
      const totalScale = fit * (z / 100);
      const dispW = nw * totalScale;
      const dispH = nh * totalScale;
      const maxX = Math.max(0, (dispW - box) / 2);
      const maxY = Math.max(0, (dispH - box) / 2);
      return {
        x: Math.max(-maxX, Math.min(maxX, x)),
        y: Math.max(-maxY, Math.min(maxY, y)),
      };
    },
    [getBaseFitScale]
  );

  // Re-clamp whenever zoom or cropSize changes
  useEffect(() => {
    if (!natSize) return;
    setPan((prev) =>
      clampPan(prev.x, prev.y, zoom, natSize.w, natSize.h, cropSize)
    );
  }, [zoom, cropSize, natSize, clampPan]);

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    imgRef.current = img;
    setNatSize({ w: img.naturalWidth || 300, h: img.naturalHeight || 300 });
    setZoom(100);
    setPan({ x: 0, y: 0 });
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!natSize) return;
    setDragging(true);
    dragStartRef.current = {
      pointerX: e.clientX,
      pointerY: e.clientY,
      panX: pan.x,
      panY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || !natSize) return;
    const dx = e.clientX - dragStartRef.current.pointerX;
    const dy = e.clientY - dragStartRef.current.pointerY;
    setPan(
      clampPan(
        dragStartRef.current.panX + dx,
        dragStartRef.current.panY + dy,
        zoom,
        natSize.w,
        natSize.h,
        cropSize
      )
    );
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer already released
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    setZoom((prev) =>
      Math.max(100, Math.min(320, prev - Math.sign(e.deltaY) * 12))
    );
  };

  const handleApply = () => {
    const img = imgRef.current;
    if (!img || !natSize) return;

    const outSize = 256;
    const canvas = document.createElement("canvas");
    canvas.width = outSize;
    canvas.height = outSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const fit = getBaseFitScale(natSize.w, natSize.h, cropSize);
    const totalScale = fit * (zoom / 100);

    // Source square in natural image pixels corresponding to the centered cropSize box:
    // A point (sx, sy) relative to natural image center maps on screen to:
    // screenX = sx * totalScale + pan.x
    // Top-left of crop box is screenX = -cropSize/2, screenY = -cropSize/2
    const srcW = cropSize / totalScale;
    const srcH = cropSize / totalScale;
    const srcCenterX = natSize.w / 2 - pan.x / totalScale;
    const srcCenterY = natSize.h / 2 - pan.y / totalScale;
    const sx = srcCenterX - srcW / 2;
    const sy = srcCenterY - srcH / 2;

    ctx.fillStyle = "#151921";
    ctx.fillRect(0, 0, outSize, outSize);
    ctx.drawImage(img, sx, sy, srcW, srcH, 0, 0, outSize, outSize);

    const dataUrl = canvas.toDataURL("image/jpeg", 0.86);
    onApply(dataUrl);
  };

  const fitScale = natSize
    ? getBaseFitScale(natSize.w, natSize.h, cropSize)
    : 1;
  const dispW = natSize ? natSize.w * fitScale : cropSize;
  const dispH = natSize ? natSize.h * fitScale : cropSize;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-xs p-3 sm:p-5 select-none">
      <div className="w-full max-w-lg rounded-2xl border border-zinc-800 bg-[#0f1217] shadow-2xl flex flex-col overflow-hidden">
        {/* Header: <- Editar contenido multimedia | Aplicar */}
        <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-800/80 bg-[#0f1217] z-20">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onCancel}
              aria-label="Volver"
              className="w-8 h-8 rounded-full flex items-center justify-center text-zinc-200 hover:bg-zinc-800 transition cursor-pointer"
            >
              <i className="bi bi-arrow-left text-lg" />
            </button>
            <h2 className="text-sm sm:text-base font-semibold text-zinc-100">
              Editar contenido multimedia
            </h2>
          </div>

          <button
            type="button"
            onClick={handleApply}
            className="px-4 py-1.5 rounded-full bg-zinc-100 text-zinc-950 text-xs sm:text-sm font-semibold hover:bg-white transition cursor-pointer"
          >
            Aplicar
          </button>
        </div>

        {/* Drag & Crop Stage */}
        <div
          ref={stageRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onWheel={handleWheel}
          style={{ touchAction: "none" }}
          className="relative h-[330px] sm:h-[380px] w-full bg-[#07090c] flex items-center justify-center overflow-hidden cursor-grab active:cursor-grabbing"
        >
          {/* Underlying image */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={imageSrc}
            alt="Vista previa"
            onLoad={handleImageLoad}
            draggable={false}
            style={{
              width: natSize ? `${dispW}px` : "auto",
              height: natSize ? `${dispH}px` : "auto",
              maxWidth: "none",
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${
                zoom / 100
              })`,
              transformOrigin: "center center",
            }}
            className="pointer-events-none select-none"
          />

          {/* Bright blue square crop border + dimmed outer veil */}
          <div
            style={{
              width: `${cropSize}px`,
              height: `${cropSize}px`,
              boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.64)",
            }}
            className="absolute border-2 border-sky-400 pointer-events-none"
          />
        </div>

        {/* Zoom Slider Bar */}
        <div className="flex items-center justify-center gap-3 px-6 py-3.5 border-t border-zinc-800/80 bg-[#0f1217] z-20">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(100, z - 15))}
            aria-label="Alejar"
            className="text-zinc-400 hover:text-zinc-200 transition cursor-pointer"
          >
            <i className="bi bi-zoom-out text-base" />
          </button>

          <input
            type="range"
            min={100}
            max={320}
            step={1}
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
            aria-label="Nivel de zoom"
            className="w-52 sm:w-64"
          />

          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(320, z + 15))}
            aria-label="Acercar"
            className="text-zinc-400 hover:text-zinc-200 transition cursor-pointer"
          >
            <i className="bi bi-zoom-in text-base" />
          </button>
        </div>
      </div>
    </div>
  );
}
