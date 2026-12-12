import { execFileSync } from 'node:child_process';

// Unlike "pnpm test", the standalone chaos script has no pretest hook.
export default function setup() {
  execFileSync('pnpm', ['--filter', '@turnstone/shared', 'build'], { stdio: 'inherit' });
}
