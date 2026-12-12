import type { BootstrapBridge } from '@turnstone/shared';
import { useEffect, useState } from 'react';

declare global {
  interface Window {
    turnstone?: BootstrapBridge;
  }
}

export function App() {
  const [version, setVersion] = useState<string>();
  useEffect(() => {
    void window.turnstone?.getInfo().then(info => setVersion(info.version));
  }, []);
  return (
    <main>
      <h1>Turnstone</h1>
      <p>ローカル Bot ワークスペース</p>
      {version && <small>Version {version}</small>}
    </main>
  );
}
