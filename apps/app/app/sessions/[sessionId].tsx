import { useLocalSearchParams } from 'expo-router';

import { SessionRoute } from '../../src/shell/session-route';

export default function SessionPage() {
  const params = useLocalSearchParams<{ sessionId?: string | string[] }>();
  const sessionId = Array.isArray(params.sessionId) ? params.sessionId[0] : params.sessionId;
  return <SessionRoute sessionId={sessionId} />;
}
