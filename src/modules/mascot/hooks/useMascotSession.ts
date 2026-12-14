import { useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { ProjectSession } from '@/shared/types';

type SessionResponse = { data: { sessionId: string; provider: string } };

/** Finds or creates the mascot conversation of the project, or of one of its cards when `cardId` is given; `session` is null until it is known, `error` set if the server refuses. */
export function useMascotSession(projectId: string, cardId: string | null = null) {
  // The mascot conversation of the project, in the shape the chat expects; null while it is being resolved.
  const [session, setSession] = useState<ProjectSession | null>(null);
  // Why the conversation could not be opened, shown instead of the chat.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSession(null);
    setError(null);
    void (async () => {
      try {
        const body = await readApiJson<SessionResponse>(await api.mascot.session(projectId, cardId));
        if (cancelled) return;
        setSession({
          id: body.data.sessionId,
          provider: body.data.provider as ProjectSession['provider'],
          __provider: body.data.provider as ProjectSession['provider'],
          __projectId: projectId,
          isMascot: true,
          title: 'Mascot',
        });
      } catch (sessionError) {
        if (!cancelled) setError(sessionError instanceof Error ? sessionError.message : String(sessionError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, cardId]);

  return { session, error };
}
