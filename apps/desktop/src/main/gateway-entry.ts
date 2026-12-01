import { join } from "node:path";
import { parsePicoEnv } from "@pico/core/env";
import {
  defaultGatewayHome,
  gatewayAuthorizationMetrics,
  readGatewayConfiguration,
  startConfiguredRemoteGateway,
} from "@pico/remote-gateway/desktop";
import { LocalRuntimeClient } from "@pico/pico-host/local-runtime-client";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--home" || !args[1])
    throw new Error("Invalid gateway arguments");
  const home = args[1] ?? defaultGatewayHome();
  const config = await readGatewayConfiguration(home);
  const env = parsePicoEnv(process.env);
  const gateway = await startConfiguredRemoteGateway({
    home,
    ...(env.PICO_GATEWAY_BUILD_ID ? { buildId: env.PICO_GATEWAY_BUILD_ID } : {}),
    ...(env.PICO_GATEWAY_SUPERVISION_GENERATION !== undefined
      ? { supervisionGeneration: env.PICO_GATEWAY_SUPERVISION_GENERATION }
      : {}),
    createRuntimeClient: (deviceId) =>
      new LocalRuntimeClient({
        ...(config.runtimeHostRootPath ? { runtimeHostRootPath: config.runtimeHostRootPath } : {}),
        candidateEntrypoint: join(__dirname, "daemon.cjs"),
        onResponseMetrics: (metric) => gatewayAuthorizationMetrics.recordTransport(metric),
        terminalOwnerId: `remote:${deviceId}`,
        surface: "inspect",
      }),
  });
  const close = (): void => {
    void gateway.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
void main().catch(() => {
  process.exitCode = 1;
});
