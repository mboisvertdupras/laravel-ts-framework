import { POSTGRES } from "./config";
import { onCleanup, run, runOrThrow } from "./proc";

async function dockerUp(): Promise<boolean> {
  const result = await run(["docker", "info", "--format", "{{.ServerVersion}}"]).catch(() => null);
  return result !== null && result.code === 0;
}

/**
 * Make sure a Docker daemon answers. On macOS with OrbStack installed, start it when it is stopped and stop it
 * again afterwards so the machine ends the run as it began.
 */
export async function ensureDocker(log: (line: string) => void): Promise<void> {
  if (await dockerUp()) return;

  const orbctl = Bun.which("orbctl");
  if (!orbctl) {
    throw new Error("Docker is not reachable and OrbStack (orbctl) is not installed. Start Docker, then rerun.");
  }

  log("Docker is not running; starting OrbStack…");
  await runOrThrow([orbctl, "start"]);
  for (let i = 0; i < 120; i++) {
    if (await dockerUp()) break;
    await Bun.sleep(500);
  }
  if (!(await dockerUp())) throw new Error("OrbStack started but the Docker daemon never became reachable.");

  onCleanup("stop OrbStack", async () => {
    const leftovers = await run(["docker", "ps", "-q"]);
    if (leftovers.stdout.trim() === "") {
      await run([orbctl, "stop"]);
    }
  });
}

async function psql(sql: string, database = "postgres"): Promise<void> {
  await runOrThrow(["docker", "exec", POSTGRES.container, "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-c", sql]);
}

export async function startPostgres(log: (line: string) => void): Promise<void> {
  await run(["docker", "rm", "-f", POSTGRES.container]);
  log(`Starting Postgres (${POSTGRES.image}) as ${POSTGRES.container} on 127.0.0.1:${POSTGRES.hostPort}…`);

  onCleanup(
    "remove Postgres container",
    async () => {
      await run(["docker", "rm", "-f", POSTGRES.container]);
    },
    () => {
      Bun.spawnSync(["docker", "rm", "-f", POSTGRES.container], { stdout: "ignore", stderr: "ignore" });
    },
  );

  await runOrThrow([
    "docker",
    "run",
    "-d",
    "--name",
    POSTGRES.container,
    "-e",
    "POSTGRES_HOST_AUTH_METHOD=trust",
    "-p",
    `127.0.0.1:${POSTGRES.hostPort}:5432`,
    POSTGRES.image,
  ]);

  // The image starts a temporary server to initialise the cluster before the real one, so a single "ready" is not enough.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const logs = await run(["docker", "logs", POSTGRES.container]);
    const ready = `${logs.stdout}${logs.stderr}`.split("database system is ready to accept connections").length - 1;
    if (ready >= 2) {
      const probe = await run(["docker", "exec", POSTGRES.container, "psql", "-U", "postgres", "-c", "select 1"]);
      if (probe.code === 0) return;
    }
    await Bun.sleep(300);
  }
  throw new Error("Postgres did not become ready within 60s.");
}

/** A fresh, empty database for one app. */
export async function recreateDatabase(name: string): Promise<void> {
  await psql(`drop database if exists ${name} with (force)`);
  await psql(`create database ${name}`);
}

export function postgresUrl(database: string): string {
  return `postgres://postgres@127.0.0.1:${POSTGRES.hostPort}/${database}`;
}
