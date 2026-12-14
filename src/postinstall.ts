import { resolveAppPaths } from './core/paths.js';
import { loginAgent } from './daemon/autostart.js';

await loginAgent(resolveAppPaths())?.install();
