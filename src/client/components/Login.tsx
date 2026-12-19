import { useEffect, useState, type FormEvent } from 'react';
import type { User } from '../../shared/types';
import { api } from '../api';

export function Login({ onSignedIn }: { onSignedIn: (user: User) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    api.config().then(
      (c) => setDemo(c.demoAccounts),
      () => {},
    );
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    try {
      onSignedIn((await api.login(username, password)).user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign in failed');
    }
  }

  return (
    <main className="login">
      <h1>Incident board</h1>
      <form onSubmit={submit}>
        <label>
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button type="submit">Sign in</button>
      </form>
      {demo && (
        <p className="hint">
          Demo-only accounts: <code>demo-commander</code>, <code>demo-responder</code>, <code>demo-viewer</code>. Password{' '}
          <code>demo-only-password</code>.
        </p>
      )}
    </main>
  );
}
