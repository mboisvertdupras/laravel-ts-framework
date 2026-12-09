import { bigint, integer as pgInteger, pgTable, serial, text as pgText, timestamp } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export function sqliteTimestamps() {
  return {
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  };
}

export function sqliteSoftDeletes() {
  return {
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
  };
}

export function pgTimestamps() {
  return {
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  };
}

export function pgSoftDeletes() {
  return {
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  };
}

export function laravelPgTables() {
  const laravelCache = pgTable("laravel_cache", {
    key: pgText("key").primaryKey(),
    value: pgText("value").notNull(),
    expiration: pgInteger("expiration").notNull(),
  });

  const laravelCacheLocks = pgTable("laravel_cache_locks", {
    key: pgText("key").primaryKey(),
    owner: pgText("owner").notNull(),
    expiration: pgInteger("expiration").notNull(),
  });

  const laravelSessions = pgTable("laravel_sessions", {
    id: pgText("id").primaryKey(),
    userId: bigint("user_id", { mode: "number" }),
    ipAddress: pgText("ip_address"),
    userAgent: pgText("user_agent"),
    payload: pgText("payload").notNull(),
    lastActivity: pgInteger("last_activity").notNull(),
  });

  const laravelJobs = pgTable("laravel_jobs", {
    id: serial("id").primaryKey(),
    queue: pgText("queue").notNull(),
    payload: pgText("payload").notNull(),
    attempts: pgInteger("attempts").notNull().default(0),
    reservedAt: pgInteger("reserved_at"),
    availableAt: pgInteger("available_at").notNull(),
    createdAt: pgInteger("created_at").notNull(),
  });

  const laravelFailedJobs = pgTable("laravel_failed_jobs", {
    id: serial("id").primaryKey(),
    uuid: pgText("uuid").notNull(),
    queue: pgText("queue").notNull(),
    payload: pgText("payload").notNull(),
    exception: pgText("exception").notNull(),
    failedAt: pgInteger("failed_at").notNull(),
  });

  const laravelFeatures = pgTable("laravel_features", {
    name: pgText("name").notNull(),
    scope: pgText("scope").notNull(),
    value: pgText("value").notNull(),
    updatedAt: pgInteger("updated_at").notNull(),
  });

  const laravelWorkflows = pgTable("laravel_workflows", {
    id: pgText("id").primaryKey(),
    name: pgText("name").notNull(),
    status: pgText("status").notNull(),
    stateJson: pgText("state_json").notNull(),
    wakeAt: pgInteger("wake_at"),
    updatedAt: pgInteger("updated_at").notNull(),
  });

  const laravelNotifications = pgTable("laravel_notifications", {
    id: pgText("id").primaryKey(),
    notifiableType: pgText("notifiable_type").notNull(),
    notifiableId: pgText("notifiable_id").notNull(),
    type: pgText("type").notNull(),
    data: pgText("data").notNull(),
    readAt: pgInteger("read_at"),
    createdAt: pgInteger("created_at").notNull(),
  });

  return {
    laravelCache,
    laravelCacheLocks,
    laravelSessions,
    laravelJobs,
    laravelFailedJobs,
    laravelFeatures,
    laravelWorkflows,
    laravelNotifications,
  };
}

export function laravelSqliteTables() {
  const laravelCache = sqliteTable("laravel_cache", {
    key: text("key").primaryKey(),
    value: text("value").notNull(),
    expiration: integer("expiration").notNull(),
  });

  const laravelCacheLocks = sqliteTable("laravel_cache_locks", {
    key: text("key").primaryKey(),
    owner: text("owner").notNull(),
    expiration: integer("expiration").notNull(),
  });

  const laravelSessions = sqliteTable("laravel_sessions", {
    id: text("id").primaryKey(),
    userId: integer("user_id"),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    payload: text("payload").notNull(),
    lastActivity: integer("last_activity").notNull(),
  });

  const laravelJobs = sqliteTable("laravel_jobs", {
    id: integer("id").primaryKey({ autoIncrement: true }),
    queue: text("queue").notNull(),
    payload: text("payload").notNull(),
    attempts: integer("attempts").notNull().default(0),
    reservedAt: integer("reserved_at"),
    availableAt: integer("available_at").notNull(),
    createdAt: integer("created_at").notNull(),
  });

  const laravelFailedJobs = sqliteTable("laravel_failed_jobs", {
    id: integer("id").primaryKey({ autoIncrement: true }),
    uuid: text("uuid").notNull(),
    queue: text("queue").notNull(),
    payload: text("payload").notNull(),
    exception: text("exception").notNull(),
    failedAt: integer("failed_at").notNull(),
  });

  const laravelFeatures = sqliteTable("laravel_features", {
    name: text("name").notNull(),
    scope: text("scope").notNull(),
    value: text("value").notNull(),
    updatedAt: integer("updated_at").notNull(),
  });

  const laravelWorkflows = sqliteTable("laravel_workflows", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    status: text("status").notNull(),
    stateJson: text("state_json").notNull(),
    wakeAt: integer("wake_at"),
    updatedAt: integer("updated_at").notNull(),
  });

  const laravelNotifications = sqliteTable("laravel_notifications", {
    id: text("id").primaryKey(),
    notifiableType: text("notifiable_type").notNull(),
    notifiableId: text("notifiable_id").notNull(),
    type: text("type").notNull(),
    data: text("data").notNull(),
    readAt: integer("read_at"),
    createdAt: integer("created_at").notNull(),
  });

  return {
    laravelCache,
    laravelCacheLocks,
    laravelSessions,
    laravelJobs,
    laravelFailedJobs,
    laravelFeatures,
    laravelWorkflows,
    laravelNotifications,
  };
}
