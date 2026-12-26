import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toJstString } from '@line-crm/db';
import { sqliteD1 } from '../test-support/sqlite-d1.js';
import {
  INCOMING_MAIL_SCAN_LIMIT,
  INCOMING_MAIL_SEND_LIMIT,
  isIncomingMailTick,
  processIncomingMailNotifications,
  type IncomingMailEnv,
} from './incoming-mail-notifier.js';

const schema = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../../packages/db/bootstrap.sql'),
  'utf8',
);
const T0 = Date.parse('2026-12-26T01:03:00.000Z'); // 10:03 JST
const MIN = 60_000;
const at = (minutes: number) => new Date(T0 + minutes * MIN);

type Mail = { from: string; to: string; subject: string; text: string };

function setup() {
  const { db, sqlite } = sqliteD1();
  sqlite.exec(schema);
  sqlite.exec(`
    INSERT INTO line_accounts(id,channel_id,name,channel_access_token,channel_secret)
      VALUES('a1','c1','教室A','x','x'),('a2','c2','教室B','x','x');
    INSERT INTO friends(id,line_user_id,display_name,line_account_id)
      VALUES('f1','U1','合成 太郎','a1'),('f2','U2','合成 花子','a2'),('f3','U3',NULL,'a1');`);
  const mails: Mail[] = [];
  const send = vi.fn(async (mail: Mail) => {
    mails.push(mail);
    return { messageId: 'synthetic' };
  });
  const env: IncomingMailEnv = {
    DB: db,
    INCOMING_MAIL: { send } as unknown as SendEmail,
    INCOMING_MAIL_TO: 'to@example.com',
    INCOMING_MAIL_FROM: 'from@example.com',
    ADMIN_ORIGIN: 'https://admin.example.com, https://other.example.com',
  };
  let n = 0;
  const insert = sqlite.prepare(
    `INSERT INTO messages_log(id,friend_id,direction,message_type,content,source,line_account_id,created_at)
     VALUES(?,?,?,?,'秘密の本文',?,?,?)`,
  );
  const log = (
    friend: string,
    minutes: number,
    o: { direction?: string; type?: string; source?: string; account?: string | null } = {},
  ) =>
    insert.run(
      `m${n++}`, friend, o.direction ?? 'incoming', o.type ?? 'text', o.source ?? 'user',
      o.account ?? null, toJstString(at(minutes)),
    );
  const run = (minutes: number) => processIncomingMailNotifications(env, at(minutes));
  return { db, sqlite, env, mails, send, log, run };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('isIncomingMailTick', () => {
  const tick = (cron: string, minute: number) => ({
    cron,
    scheduledTime: Date.UTC(2026, 0, 1, 0, minute),
  });
  it('1時間に6回、5分ジョブと重ならない分にだけ通す', () => {
    const minutes = Array.from({ length: 60 }, (_, m) => m).filter((m) =>
      isIncomingMailTick(tick('* * * * *', m)),
    );
    expect(minutes).toEqual([3, 13, 23, 33, 43, 53]);
  });
  it('5分足 cron でも10分に1回、6時間足では通さない', () => {
    const minutes = Array.from({ length: 12 }, (_, i) => i * 5).filter((m) =>
      isIncomingMailTick(tick('*/5 * * * *', m)),
    );
    expect(minutes).toEqual([5, 15, 25, 35, 45, 55]);
    expect(isIncomingMailTick(tick('0 */6 * * *', 3))).toBe(false);
  });
});

describe('processIncomingMailNotifications', () => {
  it('有効化より前の受信は知らせず、以後の受信を指定の件名・本文で送る', async () => {
    const s = setup();
    s.log('f1', -5);
    await s.run(0);
    expect(s.mails).toHaveLength(0);

    s.log('f1', 3, { account: 'a1' });
    expect(await s.run(10)).toEqual({ sent: 1, failed: 0 });
    expect(s.mails).toEqual([
      {
        from: 'from@example.com',
        to: 'to@example.com',
        subject: '【LINE新着】教室A／合成 太郎',
        text:
          'アカウント名: 教室A\n送信者名: 合成 太郎\n受信時刻: 2026-12-26 10:06（日本時間）\n' +
          '管理画面: https://admin.example.com/chats?friend=f1\n',
      },
    ]);
    expect(JSON.stringify(s.mails)).not.toContain('秘密の本文');
    await s.run(20);
    expect(s.mails).toHaveLength(1);
  });

  it('続けて届いた分は1通にまとめ、画像・スタンプも対象にする', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 1, { account: 'a1' });
    s.log('f1', 2, { type: 'image' }); // 非テキストは line_account_id が NULL で記録される
    s.log('f1', 3, { type: 'sticker' });
    await s.run(10);
    expect(s.mails).toHaveLength(1);
    expect(s.mails[0]!.text).toContain('2026-12-26 10:04 〜 2026-12-26 10:06');
  });

  it('人ごと・アカウントごとに分ける', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 1, { account: 'a1' });
    s.log('f2', 1, { account: 'a2' });
    s.log('f1', 2, { account: 'a2' });
    await s.run(10);
    expect(s.mails.map((m) => m.subject).sort()).toEqual([
      '【LINE新着】教室A／合成 太郎',
      '【LINE新着】教室B／合成 太郎',
      '【LINE新着】教室B／合成 花子',
    ]);
  });

  it('自分の送信・自動返信・一斉配信・postback では送らない', async () => {
    const s = setup();
    await s.run(0);
    for (const source of ['manual', 'auto_reply', 'automation', 'scenario', 'broadcast', 'external']) {
      s.log('f1', 1, { direction: 'outgoing', source });
    }
    s.log('f1', 2, { source: 'postback' });
    await s.run(10);
    await s.run(20);
    expect(s.send).not.toHaveBeenCalled();
  });

  it('会話の途中なら待ち、その間に別の人の分は送って二重に送らない', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 9);
    s.log('f2', 5);
    s.log('f2', 9.2); // f2 も途中
    s.log('f3', 9.3);
    s.sqlite.exec(`DELETE FROM messages_log WHERE friend_id='f3'`);
    await s.run(10);
    expect(s.mails).toHaveLength(0);
    s.log('f3', 10.5);
    s.log('f1', 19.5); // f1 は最初から10分以上たっているので送る
    await s.run(20);
    expect(s.mails.map((m) => m.subject).sort()).toEqual([
      '【LINE新着】教室A／合成 太郎',
      '【LINE新着】教室A／名前未取得',
      '【LINE新着】教室B／合成 花子',
    ]);
    await s.run(30);
    await s.run(40);
    expect(s.mails).toHaveLength(3);
  });

  it('待っている人より後ろの人を先に送っても、次の回で重ねて送らない', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 7.8);
    s.log('f2', 7.9);
    s.log('f1', 9.5);
    await s.run(10); // f2 だけ
    expect(s.mails.map((m) => m.subject)).toEqual(['【LINE新着】教室B／合成 花子']);
    await s.run(20);
    await s.run(30);
    expect(s.mails.map((m) => m.subject)).toEqual([
      '【LINE新着】教室B／合成 花子',
      '【LINE新着】教室A／合成 太郎',
    ]);
  });

  it('送信に失敗したら次の回で送り直し、成功した人には重ねて送らない', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 1);
    s.log('f2', 2);
    s.send.mockRejectedValueOnce(Object.assign(new Error('to@example.com'), { code: 'E_X' }));
    expect(await s.run(10)).toEqual({ sent: 1, failed: 1 });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('example.com');
    expect(await s.run(20)).toEqual({ sent: 1, failed: 0 });
    expect(await s.run(30)).toEqual({ sent: 0, failed: 0 });
    expect(s.mails.map((m) => m.subject)).toEqual([
      '【LINE新着】教室B／合成 花子',
      '【LINE新着】教室A／合成 太郎',
    ]);
  });

  it('同時に2回動いても片方だけが送る。送信中に落ちたら確保の期限後に再開する', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 1);
    await Promise.all([s.run(10), s.run(10)]);
    expect(s.mails).toHaveLength(1);

    s.log('f1', 15);
    const state = s.sqlite
      .prepare(`SELECT value FROM account_settings WHERE key='state'`)
      .get() as { value: string };
    s.sqlite
      .prepare(`UPDATE account_settings SET value=? WHERE key='state'`)
      .run(JSON.stringify({ ...JSON.parse(state.value), leaseUntil: at(22).getTime() }));
    await s.run(20);
    expect(s.mails).toHaveLength(1);
    await s.run(30);
    expect(s.mails).toHaveLength(2);
  });

  it('宛先・差出人・binding のどれかが無ければ DB も読まない', async () => {
    const s = setup();
    const prepare = vi.spyOn(s.db, 'prepare');
    for (const key of ['INCOMING_MAIL', 'INCOMING_MAIL_TO', 'INCOMING_MAIL_FROM'] as const) {
      await processIncomingMailNotifications({ ...s.env, [key]: undefined }, at(0));
    }
    expect(prepare).not.toHaveBeenCalled();
  });

  it('長く止めたあとに戻しても、24時間より古い受信は知らせない', async () => {
    const s = setup();
    await s.run(0);
    s.log('f1', 5);
    s.log('f2', 3 * 24 * 60 - 60);
    await s.run(3 * 24 * 60);
    expect(s.mails.map((m) => m.subject)).toEqual(['【LINE新着】教室B／合成 花子']);
  });

  it('壊れた状態は、過去の分を送らずに作り直す', async () => {
    const s = setup();
    await s.run(0);
    s.sqlite.exec(`UPDATE account_settings SET value='{' WHERE key='state'`);
    s.log('f1', 1);
    await s.run(10);
    expect(s.mails).toHaveLength(0);
    s.log('f1', 15);
    await s.run(20);
    expect(s.mails).toHaveLength(1);
  });

  it('名前の改行で件名や本文の行を増やせない', async () => {
    const s = setup();
    s.sqlite
      .prepare(`UPDATE friends SET display_name=? WHERE id='f1'`)
      .run(`A\r\nBcc: x@example.com\u2028${'長'.repeat(200)}`);
    await s.run(0);
    s.log('f1', 1);
    await s.run(10);
    expect(s.mails[0]!.subject).not.toMatch(/[\r\n\u2028]/);
    expect(Array.from(s.mails[0]!.subject).length).toBeLessThan(90);
    expect(s.mails[0]!.text.trim().split('\n')).toHaveLength(4);
  });

  it('同時刻の大量配信にはさまれた受信も、上限をまたいで取りこぼさない', async () => {
    const s = setup();
    await s.run(0);
    s.sqlite.transaction(() => {
      for (let i = 0; i < INCOMING_MAIL_SCAN_LIMIT + 50; i++) {
        s.log('f2', 1, { direction: 'outgoing', source: 'broadcast' });
      }
      s.log('f1', 1);
    })();
    await s.run(10);
    expect(s.mails).toHaveLength(0);
    await s.run(20);
    expect(s.mails).toHaveLength(1);
  });

  it('1回の送信数を抑え、残りは次の回で送る', async () => {
    const s = setup();
    await s.run(0);
    const total = INCOMING_MAIL_SEND_LIMIT + 3;
    for (let i = 0; i < total; i++) {
      s.sqlite
        .prepare(`INSERT INTO friends(id,line_user_id,display_name,line_account_id) VALUES(?,?,?,'a1')`)
        .run(`g${i}`, `G${i}`, `合成${i}`);
      s.log(`g${i}`, 1 + i / 100);
    }
    await s.run(10);
    expect(s.mails).toHaveLength(INCOMING_MAIL_SEND_LIMIT);
    await s.run(20);
    await s.run(30);
    expect(s.mails).toHaveLength(total);
    expect(new Set(s.mails.map((m) => m.subject)).size).toBe(total);
  });
});

// 単位は SQLite VM 命令数。D1 の課金行数ではない。
const PROBE = `
import json, sqlite3, sys
d = json.load(sys.stdin)
def vm(sql, history):
    c = sqlite3.connect(':memory:')
    c.executescript(d['schema'])
    c.execute("INSERT INTO friends(id,line_user_id) VALUES('f','U')")
    c.executemany("INSERT INTO messages_log(id,friend_id,direction,message_type,content,source,created_at) VALUES(?,'f','incoming','text','x','user','2026-01-01T00:00:00.000+09:00')", ((str(i),) for i in range(history)))
    c.executemany("INSERT INTO messages_log(id,friend_id,direction,message_type,content,source,created_at) VALUES(?,'f','incoming','text','x','user','2026-12-26T10:05:00.000+09:00')", (('n%d' % i,) for i in range(5)))
    n = [0]
    def step():
        n[0] += 1
        return 0
    c.set_progress_handler(step, 1)
    rows = c.execute(sql, d['params']).fetchall()
    assert len(rows) == 5
    return n[0]
scales = [100, 10000, 100000]
print(json.dumps({
    'scan': [vm(d['sql'], s) for s in scales],
    'bad': [vm(d['sql'].replace('INDEXED BY idx_messages_log_created_at', 'NOT INDEXED'), s) for s in scales[:2]],
}))
`;

describe('処理量', () => {
  it('履歴が100倍・1000倍でも新着の読み取り量は増えない', async () => {
    const s = setup();
    await s.run(0);
    const queries: { sql: string; params: unknown[] }[] = [];
    const prepare = s.db.prepare.bind(s.db);
    vi.spyOn(s.db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...params: unknown[]) => {
        queries.push({ sql, params });
        return bind(...params);
      };
      return statement;
    });
    await s.run(10);
    // 新着が無い回は、状態と新着の2文だけ。書込みはしない。
    expect(queries).toHaveLength(2);
    const scan = queries[1]!;
    const probe = spawnSync('python3', ['-c', PROBE], {
      input: JSON.stringify({ schema, ...scan }),
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(probe.status, probe.stderr).toBe(0);
    const report = JSON.parse(probe.stdout) as { scan: number[]; bad: number[] };
    console.info('incoming-mail-cost-report', JSON.stringify(report));
    expect(Math.max(...report.scan)).toBeLessThan(report.scan[0]! * 1.2);
    // 索引を外した悪い実装なら、この検査は失敗する。
    expect(report.bad[1]!).toBeGreaterThan(report.bad[0]! * 10);
  }, 70_000);
});
