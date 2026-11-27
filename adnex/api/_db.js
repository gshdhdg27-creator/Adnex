import pg from "pg";

const { Pool } = pg;

let pool;

if (process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0") {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

function pickConnectionString() {
  const candidates = [
    process.env.POSTGRES_URL,
    process.env.POSTGRES_PRISMA_URL,
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL_NON_POOLING,
  ].filter(Boolean);

  const pooled = candidates.find(
    (c) => /pooler\.supabase|:6543|pgbouncer=true/i.test(c)
  );
  if (pooled) return pooled;

  for (const c of candidates) {
    if (/postgres(ql)?:\/\//i.test(c)) return c;
  }

  const host = process.env.POSTGRES_HOST || process.env.PGHOST;
  const user = process.env.POSTGRES_USER || process.env.PGUSER;
  const password = process.env.POSTGRES_PASSWORD || process.env.PGPASSWORD;
  const database = process.env.POSTGRES_DATABASE || process.env.PGDATABASE || "postgres";
  if (host && user && password) {
    return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:5432/${database}`;
  }
  return candidates[0] || null;
}

function normalizeConnectionString(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete("sslmode");
    u.searchParams.delete("sslrootcert");
    u.searchParams.delete("sslcert");
    u.searchParams.delete("sslkey");

    const isPooler =
      /pooler\.supabase/i.test(u.hostname) ||
      u.port === "6543" ||
      u.searchParams.get("pgbouncer") === "true";

    if (isPooler) {
      u.searchParams.set("pgbouncer", "true");
      if (!u.searchParams.has("connection_limit")) {
        u.searchParams.set("connection_limit", "1");
      }
    }
    return u.toString();
  } catch {
    return String(url).replace(/[?&]sslmode=[^&]*/gi, "");
  }
}

function detectSource(raw) {
  if (!raw) return "none";
  if (raw === process.env.POSTGRES_URL) return "POSTGRES_URL";
  if (raw === process.env.POSTGRES_PRISMA_URL) return "POSTGRES_PRISMA_URL";
  if (raw === process.env.DATABASE_URL) return "DATABASE_URL";
  if (raw === process.env.POSTGRES_URL_NON_POOLING) return "POSTGRES_URL_NON_POOLING";
  return "built";
}

export function getPool() {
  if (!pool) {
    const raw = pickConnectionString();
    if (!raw) {
      throw new Error("Не найдена строка подключения к БД (POSTGRES_URL / DATABASE_URL)");
    }
    const connectionString = normalizeConnectionString(raw);

    pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false, requestCert: false },
      max: 1,
      min: 0,
      idleTimeoutMillis: 2000,
      connectionTimeoutMillis: 15000,
      allowExitOnIdle: true,
    });

    pool.on("error", (err) => {
      console.error("pg pool error", err.message);
      try {
        pool.end().catch(() => {});
      } catch (_) {}
      pool = null;
    });

    pool.__adnexSource = detectSource(raw);
  }
  return pool;
}

export function getDbSource() {
  getPool();
  return pool?.__adnexSource || "unknown";
}

/** Создаёт таблицу и добивает недостающие колонки (старые деплои) */
export async function ensureMinerSchema(clientOrPool) {
  const q = clientOrPool.query.bind(clientOrPool);
  await q(`
    CREATE TABLE IF NOT EXISTS user_miners (
      user_id BIGINT NOT NULL,
      miner_id TEXT NOT NULL,
      unlocked BOOLEAN NOT NULL DEFAULT FALSE,
      ads_progress INT NOT NULL DEFAULT 0,
      pending NUMERIC(24,12) NOT NULL DEFAULT 0,
      last_accrual_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      active_until TIMESTAMPTZ,
      expires_at TIMESTAMPTZ,
      purchased_at TIMESTAMPTZ,
      PRIMARY KEY (user_id, miner_id)
    )
  `);
  // Если таблица уже была без части колонок — добавляем
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS unlocked BOOLEAN NOT NULL DEFAULT FALSE`);
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS ads_progress INT NOT NULL DEFAULT 0`);
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS pending NUMERIC(24,12) NOT NULL DEFAULT 0`);
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS last_accrual_at TIMESTAMPTZ NOT NULL DEFAULT now()`);
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS active_until TIMESTAMPTZ`);
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
  await q(`ALTER TABLE user_miners ADD COLUMN IF NOT EXISTS purchased_at TIMESTAMPTZ`);
  await q(`CREATE INDEX IF NOT EXISTS idx_user_miners_user ON user_miners(user_id)`);
}
