import { createApp } from "./app.js";
import { configFromEnv } from "./config.js";
import { installLegacyEnvAliases } from "./legacy-env.js";
import { Signer } from "./signing.js";

installLegacyEnvAliases();
const config = configFromEnv(process.env);
const app = await createApp(config);
await app.listen(config.port, config.host);
const { publicKey } = app.get(Signer);
console.log(`kaelvik-server listening on http://${config.host}:${config.port}`);
console.log(`policy public key (set as KAELVIK_POLICY_KEY on desktops): ${publicKey}`);
