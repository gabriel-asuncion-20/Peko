"use client";

import React from "react";

interface UserAvatarProps {
  avatar: string | null;
  name: string;
  speaking?: boolean;
  sizeClass?: string;
  iconSizeClass?: string;
}

export default function UserAvatar({
  avatar,
  name,
  speaking = false,
  sizeClass = "w-16 h-16",
  iconSizeClass = "text-2xl",
}: UserAvatarProps) {
  return (
    <div
      className={`${sizeClass} rounded-full overflow-hidden flex items-center justify-center bg-[#151921] transition-all duration-150 shrink-0 ${
        speaking
          ? "border-2 border-emerald-400 ring-4 ring-emerald-500/25"
          : "border-2 border-zinc-300"
      }`}
      title={name}
    >
      {avatar ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={avatar}
          alt={name}
          className="w-full h-full object-cover select-none pointer-events-none"
          draggable={false}
        />
      ) : (
        <i className={`bi bi-person text-zinc-200 ${iconSizeClass}`} />
      )}
    </div>
  );
}
