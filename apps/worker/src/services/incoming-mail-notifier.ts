import { toJstString } from '@line-crm/db';

/**
 * 友だちから届いた LINE を、オペレーターへメールで知らせる。
 *
 * - webhook には手を入れず、messages_log の受信行を10分ごとに読む。
 * - 対象は友だち本人が送った行だけ (direction='incoming', source='user')。
 *   手動返信・自動返信・一斉配信は outgoing、リッチメニューの postback は
 *   source='postback' なので入らない。
 * - メッセージ本文 (content) は SELECT しない。メールにも載せない。
 * - 「どこまで通知したか」は account_settings の1行に置く。
 *
 * 配信保証は at-least-once: 送信直後に処理が落ちると、同じ通知がもう一度届き得る。
 */

export interface IncomingMailEnv {
  DB: D1Database;
  /** send_email binding。 */
  INCOMING_MAIL?: SendEmail;
  /** 宛先・差出人は secret。どちらかが無ければ機能ごと無効。 */
  INCOMING_MAIL_TO?: string;
  INCOMING_MAIL_FROM?: string;
  ADMIN_ORIGIN?: string;
}

/** account_settings.line_account_id には FK が無いので、全体設定用の番兵を使う。 */
export const INCOMING_MAIL_SETTING_ACCOUNT = '__incoming_mail__';
export const INCOMING_MAIL_SETTING_KEY = 'state';

/** 最後の受信からこの時間たてば「一区切り」とみなす。 */
const QUIET_MS = 2 * 60_000;
/** 会話が続いていても、最初の受信からこの時間で一度知らせる。 */
const MAX_HOLD_MS = 10 * 60_000;
/** 書込み途中の行を飛ばさないよう、直近の行より先へは位置を進めない。 */
const SETTLE_MS = 60_000;
/** 停止・失敗が長引いても、これより古い受信は知らせない。 */
const MAX_BACKLOG_MS = 24 * 60 * 60_000;
const LEASE_MS = 5 * 60_000;
/** 1回に読むログ行の上限 (対象外の行も含む)。残りは次回。 */
export const INCOMING_MAIL_SCAN_LIMIT = 1000;
/** 1回に送るメールの上限。残りは次回。 */
export const INCOMING_MAIL_SEND_LIMIT = 10;

interface State {
  /** 処理済みの位置 (created_at, rowid)。 */
  at: string;
  rowid: number;
  /** 位置より後ろで通知済みの相手 → 通知に含めた最後の受信時刻。 */
  sent: Record<string, string>;
  leaseUntil?: number;
}

interface LogRow {
  rid: number;
  friend_id: string;
  created_at: string;
  is_target: number;
  account_id: string | null;
  display_name: string | null;
  account_name: string | null;
}

interface Thread {
  key: string;
  friendId: string;
  senderName: string | null;
  accountName: string | null;
  first: string;
  last: string;
}

/**
 * 10分に1回だけ通す。5分ジョブ・毎時ジョブと同じ分に重ねると1回あたりの
 * CPU 時間が増える (Workers 無料プランは 10ms) ため、分足では x3 分にずらす。
 */
export function isIncomingMailTick(event: { cron: string; scheduledTime: number }): boolean {
  const minute = new Date(event.scheduledTime).getUTCMinutes() % 10;
  if (event.cron === '* * * * *') return minute === 3;
  return event.cron === '*/5 * * * *' && minute === 5;
}

// INDEXED BY は必須。無指定だと (friend_id, direction, created_at) の全走査が
// 選ばれ得る。対象外の行も LIMIT に数えるため、絞り込みは is_target で返して JS で行う。
const SCAN_SQL = `
  SELECT ml.rowid AS rid, ml.friend_id, ml.created_at,
         (ml.direction = 'incoming' AND ml.source = 'user') AS is_target,
         COALESCE(ml.line_account_id, f.line_account_id) AS account_id,
         f.display_name, la.name AS account_name
    FROM messages_log ml INDEXED BY idx_messages_log_created_at
    LEFT JOIN friends f
      ON f.id = ml.friend_id AND ml.direction = 'incoming' AND ml.source = 'user'
    LEFT JOIN line_accounts la
      ON la.id = COALESCE(ml.line_account_id, f.line_account_id)
     AND ml.direction = 'incoming' AND ml.source = 'user'
   WHERE ml.created_at >= ? AND (ml.created_at > ? OR ml.rowid > ?)
   ORDER BY ml.created_at, ml.rowid
   LIMIT ${INCOMING_MAIL_SCAN_LIMIT}`;

function parseState(value: string): State | null {
  try {
    const s = JSON.parse(value) as Partial<State> | null;
    if (!s || typeof s.at !== 'string' || typeof s.rowid !== 'number') return null;
    return {
      at: s.at,
      rowid: s.rowid,
      sent: s.sent && typeof s.sent === 'object' ? s.sent : {},
      ...(typeof s.leaseUntil === 'number' ? { leaseUntil: s.leaseUntil } : {}),
    };
  } catch {
    return null;
  }
}

/** 読んだ時の値のままなら置き換える。別の実行が先に進めていたら false。 */
async function swapState(db: D1Database, before: string, after: string, now: Date): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE account_settings SET value = ?, updated_at = ?
        WHERE line_account_id = ? AND key = ? AND value = ?`,
    )
    .bind(after, toJstString(now), INCOMING_MAIL_SETTING_ACCOUNT, INCOMING_MAIL_SETTING_KEY, before)
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

/** 件名・本文へ入れる名前。改行などの制御文字を落とし、長さを抑える。 */
function cleanName(name: string | null, fallback: string): string {
  const cleaned = (name ?? '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, 60).join('') || fallback;
}

function buildMail(thread: Thread, adminOrigin: string | undefined) {
  const account = cleanName(thread.accountName, 'アカウント名未取得');
  const sender = cleanName(thread.senderName, '名前未取得');
  const format = (at: string) => at.slice(0, 16).replace('T', ' ');
  const first = format(thread.first);
  const last = format(thread.last);
  const origin = adminOrigin?.split(',')[0]?.trim().replace(/\/+$/, '') ?? '';
  return {
    subject: `【LINE新着】${account}／${sender}`,
    text: [
      `アカウント名: ${account}`,
      `送信者名: ${sender}`,
      `受信時刻: ${first === last ? first : `${first} 〜 ${last}`}（日本時間）`,
      `管理画面: ${origin}/chats?friend=${encodeURIComponent(thread.friendId)}`,
      '',
    ].join('\n'),
  };
}

export async function processIncomingMailNotifications(
  env: IncomingMailEnv,
  now: Date = new Date(),
): Promise<{ sent: number; failed: number }> {
  const result = { sent: 0, failed: 0 };
  const { DB: db, INCOMING_MAIL: mailer, INCOMING_MAIL_TO: to, INCOMING_MAIL_FROM: from } = env;
  if (!mailer || !to || !from) return result;

  const nowMs = now.getTime();
  const stored = await db
    .prepare('SELECT value FROM account_settings WHERE line_account_id = ? AND key = ?')
    .bind(INCOMING_MAIL_SETTING_ACCOUNT, INCOMING_MAIL_SETTING_KEY)
    .first<{ value: string }>();
  const fresh = JSON.stringify({ at: toJstString(now), rowid: 0, sent: {} } satisfies State);
  if (!stored) {
    // 有効化した時点から始める。過去の受信は知らせない。
    await db
      .prepare(
        `INSERT INTO account_settings (id, line_account_id, key, value) VALUES (?, ?, ?, ?)
         ON CONFLICT (line_account_id, key) DO NOTHING`,
      )
      .bind(crypto.randomUUID(), INCOMING_MAIL_SETTING_ACCOUNT, INCOMING_MAIL_SETTING_KEY, fresh)
      .run();
    return result;
  }
  const state = parseState(stored.value);
  if (!state) {
    console.error('[incoming-mail] invalid state, restarting from now');
    await swapState(db, stored.value, fresh, now);
    return result;
  }
  if (state.leaseUntil && state.leaseUntil > nowMs) return result;

  const floor = toJstString(new Date(nowMs - MAX_BACKLOG_MS));
  const start = state.at < floor ? { at: floor, rowid: 0 } : { at: state.at, rowid: state.rowid };
  const rows = (
    await db.prepare(SCAN_SQL).bind(start.at, start.at, start.rowid).all<LogRow>()
  ).results ?? [];
  if (rows.length === 0) return result;

  const keyOf = (row: LogRow) => `${row.friend_id}|${row.account_id ?? ''}`;
  const isPending = (row: LogRow) =>
    row.is_target === 1 && row.created_at > (state.sent[keyOf(row)] ?? '');

  const threads = new Map<string, Thread>();
  for (const row of rows) {
    if (!isPending(row)) continue;
    const key = keyOf(row);
    const thread = threads.get(key);
    if (thread) thread.last = row.created_at;
    else {
      threads.set(key, {
        key,
        friendId: row.friend_id,
        senderName: row.display_name,
        accountName: row.account_name,
        first: row.created_at,
        last: row.created_at,
      });
    }
  }
  const ready = [...threads.values()]
    .filter(
      (t) =>
        nowMs - Date.parse(t.last) >= QUIET_MS || nowMs - Date.parse(t.first) >= MAX_HOLD_MS,
    )
    .slice(0, INCOMING_MAIL_SEND_LIMIT);

  let current = stored.value;
  if (ready.length > 0) {
    // cron と DO alarm が重なっても片方だけが送るよう、送信前に確保する。
    const leased = JSON.stringify({ ...state, leaseUntil: nowMs + LEASE_MS } satisfies State);
    if (!(await swapState(db, current, leased, now))) return result;
    current = leased;
  }

  const sent = { ...state.sent };
  for (const thread of ready) {
    try {
      await mailer.send({ from, to, ...buildMail(thread, env.ADMIN_ORIGIN) });
      sent[thread.key] = thread.last;
      result.sent += 1;
    } catch (err) {
      result.failed += 1;
      // 宛先や名前がエラー文に入り得るので、コードだけ残す。
      const code = (err as { code?: unknown } | null)?.code;
      console.error('[incoming-mail] send failed', typeof code === 'string' ? code : 'unknown');
    }
  }

  // まだ知らせていない受信の手前まで位置を進める。
  const settled = toJstString(new Date(nowMs - SETTLE_MS));
  const next: State = { ...start, sent: {} };
  for (const row of rows) {
    if (row.created_at > settled) break;
    if (row.is_target === 1 && row.created_at > (sent[keyOf(row)] ?? '')) break;
    next.at = row.created_at;
    next.rowid = row.rid;
  }
  for (const [key, at] of Object.entries(sent)) {
    if (at >= next.at) next.sent[key] = at;
  }
  const value = JSON.stringify(next);
  if (value !== current && !(await swapState(db, current, value, now))) {
    console.error('[incoming-mail] state changed during run');
  }
  return result;
}
