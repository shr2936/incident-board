import { useEffect, useState } from 'react';
import type { User } from '../shared/types';
import { api } from './api';
import { Board } from './components/Board';
import { Login } from './components/Login';

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);

  useEffect(() => {
    api.me().then(
      (r) => setUser(r.user),
      () => setUser(null),
    );
  }, []);

  if (user === undefined) return <p className="loading">Loading…</p>;
  if (user === null) return <Login onSignedIn={setUser} />;
  return <Board user={user} onSignedOut={() => setUser(null)} />;
}
