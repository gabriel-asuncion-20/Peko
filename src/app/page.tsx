"use client";

import React, { useState } from "react";
import EntryScreen from "@/components/EntryScreen";
import CallRoom from "@/components/CallRoom";
import { ActiveSession } from "@/types/peko";

export default function HomePage() {
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(
    null
  );
  const [entryError, setEntryError] = useState<string | null>(null);

  if (activeSession) {
    return (
      <CallRoom
        session={activeSession}
        onExit={(errorMsg) => {
          setActiveSession(null);
          setEntryError(errorMsg || null);
        }}
      />
    );
  }

  return (
    <EntryScreen
      initialError={entryError}
      onStartSession={(session) => {
        setEntryError(null);
        setActiveSession(session);
      }}
    />
  );
}
