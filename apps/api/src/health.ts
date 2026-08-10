import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { Pool } from "pg";

export interface ServerConfiguration {
  environment: string;
  host: string;
  port: number;
  databaseUrl: string;
  objectStorageEndpoint: string;
  objectStorageBucket: string;
  objectStorageRegion: string;
  objectStorageAccessKey: string;
  objectStorageSecretKey: string;
  objectStorageForcePathStyle: boolean;
}

const required = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required server configuration: ${name}.`);
  return value;
};

const listenPort = (name: string, value: string): number => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) throw new Error(`Invalid server configuration: ${name}.`);
  return parsed;
};

export const readServerConfiguration = (): ServerConfiguration => {
  const databaseUrl = required("DATABASE_URL");
  let parsedDatabaseUrl: URL;
  try {
    parsedDatabaseUrl = new URL(databaseUrl);
  } catch {
    throw new Error("Invalid server configuration: DATABASE_URL.");
  }
  if (!/^postgres(?:ql)?:$/.test(parsedDatabaseUrl.protocol)) throw new Error("Invalid server configuration: DATABASE_URL.");

  const endpoint = required("OBJECT_STORAGE_ENDPOINT");
  try {
    new URL(endpoint);
  } catch {
    throw new Error("Invalid server configuration: OBJECT_STORAGE_ENDPOINT.");
  }

  return {
    environment: required("APP_ENV"),
    host: process.env.APP_HOST?.trim() || "0.0.0.0",
    port: listenPort("APP_PORT", required("APP_PORT")),
    databaseUrl,
    objectStorageEndpoint: endpoint,
    objectStorageBucket: required("OBJECT_STORAGE_BUCKET"),
    objectStorageRegion: required("OBJECT_STORAGE_REGION"),
    objectStorageAccessKey: required("OBJECT_STORAGE_ACCESS_KEY"),
    objectStorageSecretKey: required("OBJECT_STORAGE_SECRET_KEY"),
    objectStorageForcePathStyle: required("OBJECT_STORAGE_FORCE_PATH_STYLE") === "true"
  };
};

export const createReadinessProbe = (configuration: ServerConfiguration) => {
  const database = new Pool({ connectionString: configuration.databaseUrl, connectionTimeoutMillis: 1_000 });
  database.on("error", () => undefined);
  const storage = new S3Client({
    endpoint: configuration.objectStorageEndpoint,
    region: configuration.objectStorageRegion,
    forcePathStyle: configuration.objectStorageForcePathStyle,
    maxAttempts: 1,
    credentials: {
      accessKeyId: configuration.objectStorageAccessKey,
      secretAccessKey: configuration.objectStorageSecretKey
    }
  });
  return {
    async check(): Promise<void> {
      await database.query("SELECT 1");
      await storage.send(new HeadBucketCommand({ Bucket: configuration.objectStorageBucket }));
    },
    async close(): Promise<void> {
      storage.destroy();
      await database.end();
    }
  };
};
