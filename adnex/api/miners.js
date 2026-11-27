import { getPool, ensureMinerSchema } from "./_db.js";
import { verifyTelegramInitData } from "./_telegram.js";

/**
 * Конфиг майнеров (сервер — единственный источник правды).
 *
 * Бесплатные: разблокировка за N просмотров рекламы, работают cycleHours, потом гаснут.
 * Платные: покупка за баланс, работают 60 дней 24/7, окупаемость ~30 дней.
 *
 * Ставки:
 *  free: monthlyIncome / (30*24*3600)
 *  paid: price / (30*86400)  → за 30 дней = цена, за 60 дней = 2× цены
 */
export const MINER_DEFS = {
  free1: {
    id: "free1",
    kind: "free",
    name: "Майнер I",
    emoji: "⛏️",
    unlockAds: 10,
    cycleHours: 6,
    monthlyIncome: 1,
    ratePerSec: 1 / (30 * 24 * 3600), // ~0.0000003858
  },
  free2: {
    id: "free2",
    kind: "free",
    name: "Майнер II",
    emoji: "🛠️",
    unlockAds: 25,
    cycleHours: 12,
    monthlyIncome: 2.5,
    ratePerSec: 2.5 / (30 * 24 * 3600),
  },
  free3: {
    id: "free3",
    kind: "free",
    name: "Майнер III",
    emoji: "⚡",
    unlockAds: 50,
    cycleHours: 24,
    monthlyIncome: 5,
    ratePerSec: 5 / (30 * 24 * 3600),
  },
  // Платные: 60 дней 24/7, за период = 2× цены (окупаемость ~30 дней)
  // ratePerSec = (2 * price) / (60 * 86400) = price / (30 * 86400)
  paid1: {
    id: "paid1", kind: "paid", name: "Pro Майнер I", emoji: "💎",
    price: 100, durationDays: 60, ratePerSec: 100 / (30 * 86400),
  },
  paid2: {
    id: "paid2", kind: "paid", name: "Pro Майнер II", emoji: "💠",
    price: 250, durationDays: 60, ratePerSec: 250 / (30 * 86400),
  },
  paid3: {
    id: "paid3", kind: "paid", name: "Pro Майнер III", emoji: "🔮",
    price: 500, durationDays: 60, ratePerSec: 500 / (30 * 86400),
  },
  paid4: {
    id: "paid4", kind: "paid", name: "Pro Майнер IV", emoji: "👑",
    price: 1000, durationDays: 60, ratePerSec: 1000 / (30 * 86400),
  },
  paid5: {
    id: "paid5", kind: "paid", name: "Pro Майнер V", emoji: "🚀",
    price: 2500, durationDays: 60, ratePerSec: 2500 / (30 * 86400),
  },
  paid6: {
    id: "paid6", kind: "paid", name: "Pro Майнер VI", emoji: "⭐",
    price: 5000, durationDays: 60, ratePerSec: 5000 / (30 * 86400),
  },
  paid7: {
    id: "paid7", kind: "paid", name: "Pro Майнер VII", emoji: "🌟",
    price: 10000, durationDays: 60, ratePerSec: 10000 / (30 * 86400),
  },
  paid8: {
    id: "paid8", kind: "paid", name: "Pro Майнер VIII", emoji: "✨",
    price: 25000, durationDays: 60, ratePerSec: 25000 / (30 * 86400),
  },
  paid9: {
    id: "paid9", kind: "paid", name: "Pro Майнер IX", emoji: "🏆",
    price: 50000, durationDays: 60, ratePerSec: 50000 / (30 * 86400),
  },
  paid10: {
    id: "paid10", kind: "paid", name: "Pro Майнер X", emoji: "👑",
    price: 100000, durationDays: 60, ratePerSec: 100000 / (30 * 86400),
  },
};

const MIN_COLLECT = 0.01;

function ensureDefs() {
  return Object.values(MINER_DEFS);
}

/** Начислить pending по прошедшему времени (только пока майнер активен) */
function accrueRow(row, def, now = new Date()) {
  const last = row.last_accrual_at ? new Date(row.last_accrual_at) : now;
  let activeEnd = null;

  if (def.kind === "free") {
    if (row.active_until) activeEnd = new Date(row.active_until);
  } else if (def.kind === "paid") {
    if (row.expires_at) activeEnd = new Date(row.expires_at);
  }

  if (!activeEnd || !row.last_accrual_at) {
    return { pending: Number(row.pending) || 0, lastAccrual: last };
  }

  // Считаем только пересечение [last, now] ∩ (−∞, activeEnd]
  const from = last.getTime();
  const to = Math.min(now.getTime(), activeEnd.getTime());
  const elapsedSec = Math.max(0, (to - from) / 1000);

  const add = elapsedSec * def.ratePerSec;
  const pending = (Number(row.pending) || 0) + add;

  return {
    pending,
    lastAccrual: now.getTime() > activeEnd.getTime() ? activeEnd : now,
  };
}

async function ensureUserMinerRows(client, userId) {
  await ensureMinerSchema(client);
  for (const def of ensureDefs()) {
    await client.query(
      `INSERT INTO user_miners (user_id, miner_id, unlocked, ads_progress, pending, last_accrual_at)
       VALUES ($1, $2, false, 0, 0, now())
       ON CONFLICT (user_id, miner_id) DO NOTHING`,
      [userId, def.id]
    );
  }
}

function serializeMiner(row, def, now = new Date()) {
  const { pending, lastAccrual } = accrueRow(row, def, now);
  const isFree = def.kind === "free";
  const activeUntil = row.active_until ? new Date(row.active_until) : null;
  const expiresAt = row.expires_at ? new Date(row.expires_at) : null;

  let status = "locked";
  if (isFree) {
    if (!row.unlocked) status = "locked";
    else if (activeUntil && activeUntil > now) status = "active";
    else status = "idle"; // разблокирован, но цикл закончился — нужно включить
  } else {
    if (expiresAt && expiresAt > now) status = "active";
    else if (row.purchased_at) status = "expired";
    else status = "for_sale";
  }

  const remainingMs = status === "active"
    ? Math.max(0, (isFree ? activeUntil : expiresAt).getTime() - now.getTime())
    : 0;

  return {
    id: def.id,
    kind: def.kind,
    name: def.name,
    emoji: def.emoji,
    unlockAds: def.unlockAds || 0,
    adsProgress: Number(row.ads_progress) || 0,
    cycleHours: def.cycleHours || null,
    monthlyIncome: def.monthlyIncome || null,
    price: def.price || null,
    durationDays: def.durationDays || null,
    ratePerSec: def.ratePerSec,
    ratePerDay: def.ratePerSec * 86400,
    unlocked: Boolean(row.unlocked) || (def.kind === "paid" && Boolean(row.purchased_at)),
    status,
    pending: +pending.toFixed(12),
    activeUntil: activeUntil ? activeUntil.toISOString() : null,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    remainingSec: Math.floor(remainingMs / 1000),
    serverNow: now.toISOString(),
    lastAccrualAt: lastAccrual instanceof Date ? lastAccrual.toISOString() : new Date(lastAccrual).toISOString(),
  };
}

/**
 * Важно: при pool max=1 нельзя вызывать pool.query, пока client ещё занят —
 * иначе status зависает, а UI показывает майнеры как «не купленные»,
 * хотя buy уже пишет «уже активен».
 */
async function loadUserMiners(pool, userId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensureUserMinerRows(client, userId);

    const res = await client.query(
      "SELECT * FROM user_miners WHERE user_id = $1",
      [userId]
    );
    const byId = Object.fromEntries(res.rows.map((r) => [r.miner_id, r]));
    const now = new Date();

    for (const def of ensureDefs()) {
      const row = byId[def.id];
      if (!row) continue;
      const { pending, lastAccrual } = accrueRow(row, def, now);
      const prev = Number(row.pending) || 0;
      if (pending - prev > 1e-15) {
        await client.query(
          `UPDATE user_miners SET pending = $1, last_accrual_at = $2 WHERE user_id = $3 AND miner_id = $4`,
          [pending, lastAccrual, userId, def.id]
        );
        row.pending = pending;
        row.last_accrual_at = lastAccrual;
      }
    }

    await client.query("COMMIT");

    // Сериализуем из уже загруженных строк — без второго pool.query
    return ensureDefs().map((def) =>
      serializeMiner(
        byId[def.id] || {
          miner_id: def.id,
          unlocked: false,
          ads_progress: 0,
          pending: 0,
          last_accrual_at: now,
        },
        def,
        now
      )
    );
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { initData, action, minerId } = req.body || {};
  if (!initData) {
    return res.status(400).json({ error: "initData is required" });
  }

  const botToken = process.env.BOT_TOKEN;
  if (!botToken) {
    return res.status(500).json({ error: "BOT_TOKEN не настроен на сервере" });
  }

  const verified = verifyTelegramInitData(initData, botToken);
  if (!verified || !verified.user) {
    return res.status(401).json({ error: "Неверная подпись Telegram initData" });
  }

  const pool = getPool();

  try {
    const userRes = await pool.query("SELECT * FROM users WHERE telegram_id = $1", [verified.user.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: "Пользователь не найден" });
    }
    const dbUser = userRes.rows[0];
    if (dbUser.is_blocked) {
      return res.status(403).json({ error: "Аккаунт заблокирован" });
    }

    const act = action || "status";

    // ---------- STATUS ----------
    if (act === "status") {
      // схема на каждый status — чтобы purchased_at/expires_at точно были
      await ensureMinerSchema(pool);
      const miners = await loadUserMiners(pool, dbUser.id);
      const totalPending = miners.reduce((s, m) => s + (m.pending || 0), 0);
      const activePaid = miners.filter((m) => m.kind === "paid" && m.status === "active").length;
      return res.status(200).json({
        ok: true,
        miners,
        totalPending: +totalPending.toFixed(12),
        minCollect: MIN_COLLECT,
        balance: Number(dbUser.balance),
        activePaid,
      });
    }

    // ---------- ACTIVATE free miner (запуск цикла) ----------
    if (act === "activate") {
      const def = MINER_DEFS[minerId];
      if (!def || def.kind !== "free") {
        return res.status(400).json({ error: "Неверный майнер" });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await ensureUserMinerRows(client, dbUser.id);
        await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [dbUser.id]);

        const mRes = await client.query(
          "SELECT * FROM user_miners WHERE user_id = $1 AND miner_id = $2 FOR UPDATE",
          [dbUser.id, minerId]
        );
        const row = mRes.rows[0];
        if (!row || !row.unlocked) {
          await client.query("ROLLBACK");
          return res.status(403).json({ error: "Сначала разблокируйте майнер просмотрами рекламы" });
        }

        const now = new Date();
        // Доначислить до текущего момента, если ещё был активен
        const accrued = accrueRow(row, def, now);
        const activeUntil = new Date(now.getTime() + def.cycleHours * 3600 * 1000);

        await client.query(
          `UPDATE user_miners
           SET pending = $1, last_accrual_at = $2, active_until = $3
           WHERE user_id = $4 AND miner_id = $5`,
          [accrued.pending, now, activeUntil, dbUser.id, minerId]
        );

        await client.query("COMMIT");
        client.release();
        const miners = await loadUserMiners(pool, dbUser.id);
        return res.status(200).json({ ok: true, miners, activatedUntil: activeUntil.toISOString() });
      } catch (e) {
        try {
          await client.query("ROLLBACK");
        } catch (_) {}
        try {
          client.release();
        } catch (_) {}
        throw e;
      }
    }

    // ---------- BUY paid miner ----------
    if (act === "buy") {
      const def = MINER_DEFS[minerId];
      if (!def || def.kind !== "paid") {
        return res.status(400).json({ error: "Неверный майнер" });
      }

      const client = await pool.connect();
      let released = false;
      try {
        await client.query("BEGIN");
        await ensureMinerSchema(client);
        await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [dbUser.id]);

        const balRes = await client.query("SELECT balance FROM users WHERE id = $1", [dbUser.id]);
        const balance = Number(balRes.rows[0].balance);
        if (balance < def.price) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Недостаточно средств", balance, price: def.price });
        }

        const mRes = await client.query(
          "SELECT * FROM user_miners WHERE user_id = $1 AND miner_id = $2 FOR UPDATE",
          [dbUser.id, minerId]
        );
        const row = mRes.rows[0];
        const now = new Date();
        if (row?.expires_at && new Date(row.expires_at) > now) {
          await client.query("ROLLBACK");
          client.release();
          released = true;
          const miners = await loadUserMiners(pool, dbUser.id);
          return res.status(409).json({
            error: "Майнер уже активен",
            ok: false,
            alreadyActive: true,
            miners,
            balance: Number(balRes.rows[0].balance),
          });
        }

        const expiresAt = new Date(now.getTime() + def.durationDays * 86400 * 1000);

        const debit = await client.query(
          "UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $1 RETURNING balance",
          [def.price, dbUser.id]
        );
        if (!debit.rows.length) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Недостаточно средств", balance, price: def.price });
        }

        // UPSERT — гарантированно пишем покупку (даже если строки ещё не было)
        const up = await client.query(
          `INSERT INTO user_miners (
             user_id, miner_id, unlocked, ads_progress, pending,
             last_accrual_at, purchased_at, expires_at
           ) VALUES ($1, $2, true, 0, 0, $3, $3, $4)
           ON CONFLICT (user_id, miner_id) DO UPDATE SET
             unlocked = true,
             purchased_at = EXCLUDED.purchased_at,
             expires_at = EXCLUDED.expires_at,
             last_accrual_at = EXCLUDED.last_accrual_at
           RETURNING *`,
          [dbUser.id, minerId, now, expiresAt]
        );

        if (!up.rows.length) {
          await client.query("ROLLBACK");
          return res.status(500).json({ error: "Не удалось сохранить покупку майнера" });
        }

        // Досоздаём остальные строки каталога (без сброса купленного)
        await ensureUserMinerRows(client, dbUser.id);

        const allRows = await client.query(
          "SELECT * FROM user_miners WHERE user_id = $1",
          [dbUser.id]
        );
        const byId = Object.fromEntries(allRows.rows.map((r) => [r.miner_id, r]));
        const miners = ensureDefs().map((d) =>
          serializeMiner(
            byId[d.id] || {
              miner_id: d.id,
              unlocked: false,
              ads_progress: 0,
              pending: 0,
              last_accrual_at: now,
            },
            d,
            now
          )
        );

        await client.query("COMMIT");

        return res.status(200).json({
          ok: true,
          balance: Number(debit.rows[0].balance),
          miners,
          expiresAt: expiresAt.toISOString(),
          purchased: true,
          minerId,
        });
      } catch (e) {
        try {
          await client.query("ROLLBACK");
        } catch (_) {}
        throw e;
      } finally {
        if (!released) {
          try {
            client.release();
          } catch (_) {}
        }
      }
    }

    // ---------- COLLECT all pending (≥ 0.01) ----------
    if (act === "collect") {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await ensureUserMinerRows(client, dbUser.id);
        await client.query("SELECT id FROM users WHERE id = $1 FOR UPDATE", [dbUser.id]);

        const mRes = await client.query(
          "SELECT * FROM user_miners WHERE user_id = $1 FOR UPDATE",
          [dbUser.id]
        );
        const now = new Date();
        let total = 0;

        for (const row of mRes.rows) {
          const def = MINER_DEFS[row.miner_id];
          if (!def) continue;
          const { pending, lastAccrual } = accrueRow(row, def, now);
          total += pending;
          await client.query(
            `UPDATE user_miners SET pending = 0, last_accrual_at = $1 WHERE user_id = $2 AND miner_id = $3`,
            [lastAccrual, dbUser.id, row.miner_id]
          );
        }

        if (total < MIN_COLLECT) {
          await client.query("ROLLBACK");
          return res.status(400).json({
            error: `Минимум для сбора ${MIN_COLLECT}`,
            totalPending: +total.toFixed(12),
            minCollect: MIN_COLLECT,
          });
        }

        const rounded = +total.toFixed(6);
        const updated = await client.query(
          `UPDATE users SET balance = balance + $1, total_earned = total_earned + $1
           WHERE id = $2 RETURNING balance, total_earned`,
          [rounded, dbUser.id]
        );

        // Реферальный % с майнинг-дохода
        if (dbUser.referred_by && rounded > 0) {
          let pct = 0.2;
          try {
            const r = await client.query("SELECT value FROM app_settings WHERE key = 'referral'");
            pct = Number(r.rows[0]?.value?.percent ?? 20) / 100;
          } catch (_) {}
          const bonus = +(rounded * pct).toFixed(6);
          if (bonus > 0) {
            await client.query(
              "UPDATE users SET balance = balance + $1, total_earned = total_earned + $1 WHERE id = $2",
              [bonus, dbUser.referred_by]
            );
            await client.query(
              "INSERT INTO referral_earnings (referrer_id, referred_id, amount, note) VALUES ($1,$2,$3,$4)",
              [dbUser.referred_by, dbUser.id, bonus, "miner_collect"]
            );
          }
        }

        await client.query("COMMIT");
        client.release();
        const miners = await loadUserMiners(pool, dbUser.id);
        return res.status(200).json({
          ok: true,
          collected: rounded,
          balance: Number(updated.rows[0].balance),
          totalEarned: Number(updated.rows[0].total_earned),
          miners,
        });
      } catch (e) {
        try {
          await client.query("ROLLBACK");
        } catch (_) {}
        try {
          client.release();
        } catch (_) {}
        throw e;
      }
    }

    return res.status(400).json({ error: "Unknown action. Use: status | activate | buy | collect" });
  } catch (err) {
    console.error("miners error", err);
    return res.status(500).json({ error: "Database error", detail: String(err.message || err) });
  }
}

/**
 * Вызывается из /api/earn при просмотре рекламы — прогресс разблокировки бесплатных майнеров.
 */
export async function progressFreeMinersOnAd(client, userId) {
  await ensureUserMinerRows(client, userId);
  const res = await client.query(
    `SELECT * FROM user_miners WHERE user_id = $1 AND miner_id LIKE 'free%' FOR UPDATE`,
    [userId]
  );
  const unlocked = [];
  for (const row of res.rows) {
    const def = MINER_DEFS[row.miner_id];
    if (!def || row.unlocked) continue;
    const next = (Number(row.ads_progress) || 0) + 1;
    if (next >= def.unlockAds) {
      await client.query(
        `UPDATE user_miners SET ads_progress = $1, unlocked = true WHERE user_id = $2 AND miner_id = $3`,
        [next, userId, row.miner_id]
      );
      unlocked.push(row.miner_id);
    } else {
      await client.query(
        `UPDATE user_miners SET ads_progress = $1 WHERE user_id = $2 AND miner_id = $3`,
        [next, userId, row.miner_id]
      );
    }
  }
  return unlocked;
}
