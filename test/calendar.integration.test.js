'use strict';

// Calendar channels through the real server, on SQLite and on PostgreSQL
// (src/socketHandlers/calendar.js, src/calendarEvents.js). Making a calendar,
// and what turning it into a forum does, is in
// calendarChannel.integration.test.js.
//
//   node --test test/calendar.integration.test.js

const assert = require('node:assert/strict');
const { setTimeout: wait } = require('node:timers/promises');
const { onBothServers, packet, emit } = require('./bothServers');

const DAY = 86400000;
const at = (days, hours = 0) => new Date(Date.UTC(2031, 2, 10) + days * DAY + hours * 3600000).toISOString();
const range = { from: at(-10), to: at(30) };
const ask = (socket, event, data) => socket.timeout(10000).emitWithAck(event, data);

function helpers({ db, drain }) {
  async function grant(person, permissions) {
    const role = await db.prepare("INSERT INTO roles (name, level, scope) VALUES (?, 10, 'server') RETURNING id").get(`Role ${person.id}`);
    for (const permission of permissions) await db.prepare('INSERT INTO role_permissions (role_id, permission, allowed) VALUES (?, ?, 1)').run(role.id, permission);
    await db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(person.id, role.id);
  }
  const setting = (key, value) => db.prepare('INSERT INTO server_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  // What these sockets hear about calendars while `work` runs.
  async function heardDuring(clients, work) {
    const got = [];
    const offs = clients.flatMap(socket => ['calendar-changed', 'calendar-removed'].map(event => {
      const listen = data => got.push([event, data.event?.id ?? data.id]);
      socket.on(event, listen);
      return () => socket.off(event, listen);
    }));
    await work();
    for (const socket of clients) await drain(socket);
    for (const off of offs) off();
    return got;
  }
  return { grant, setting, heardDuring };
}

onBothServers('calendars', async (t, server) => {
  const { kind, db, account, channelWith, connect, drain } = server;
  const { grant, heardDuring } = helpers(server);
  const boss = await account('Boss', { isAdmin: true });
  const ana = await account('Ana'), ben = await account('ben'), mod = await account('Mod'), outsider = await account('Outsider');
  await grant(mod, ['delete_message']);
  await grant(outsider, ['delete_message']);
  const { channel, clients: [N, B, M] } = await channelWith([ana, ben, mod], 'Events', 'c0051001', { is_calendar: 1 });
  const { code } = channel;
  const make = async (client, title, startsAt, rest = {}) => {
    const made = await ask(client, 'calendar-create', { code, title, startsAt, ...rest });
    assert.ok(made.ok, JSON.stringify(made));
    return made.event;
  };
  const list = async (client, asked = {}) => {
    const answer = await ask(client, 'calendar-events', { code, ...range, ...asked });
    assert.ok(answer.ok, JSON.stringify(answer));
    return answer;
  };
  const stored = id => db.prepare('SELECT title FROM calendar_events WHERE id = ?').get(id);
  let match;

  await t.test('an added event is cleaned, stored and shown to the channel', async () => {
    const live = packet(B, 'calendar-changed');
    match = await make(N, 'Title match <script>x</script>', at(1, 19), { endsAt: at(1, 22), description: ' Main event ', location: 'Arena', color: '#FF8800' });
    const { id, updatedAt, ...rest } = match;
    assert.deepEqual(rest, {
      title: 'Title match', description: 'Main event', location: 'Arena', startsAt: at(1, 19), endsAt: at(1, 22), allDay: false,
      color: '#ff8800', createdBy: ana.id, creatorName: 'Ana', going: 0, maybe: 0, mine: null,
    });
    assert.ok(Number.isInteger(id));
    assert.match(updatedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const { mine, ...forEveryone } = match;
    assert.equal(mine, null);
    assert.deepEqual(await live, { channelCode: code, event: forEveryone });
  });

  await t.test('wrong input is refused with a reason', async () => {
    const bad = async (data, reason) => assert.match((await ask(N, 'calendar-create', { code, title: 'x', startsAt: at(1), ...data })).error, reason);
    await bad({ title: ' ' }, /title/);
    await bad({ endsAt: at(0) }, /end after/);
    await bad({ startsAt: 'soon' }, /start/);
    await bad({ color: 'red' }, /color/);
    await bad({ code: 'c00510ff' }, /Calendar not found/);
    assert.match((await ask(N, 'calendar-events', { code, from: at(0), to: at(200) })).error, /too long/);
    assert.match((await ask(N, 'calendar-events', { code })).error, /Invalid range/);
    assert.match((await ask(N, 'calendar-events', null)).error, /Calendar not found/);
    for (const id of [999999, 'x', undefined]) assert.match((await ask(N, 'calendar-event', { id })).error, /Event not found/);
  });

  await t.test('a range lists what overlaps it, in order', async () => {
    const [first, late] = [await make(M, 'First', at(-5)), await make(M, 'Late', at(20))];
    const fest = await make(M, 'Festival', '2031-03-14', { endsAt: '2031-03-15', allDay: true });
    assert.deepEqual([fest.startsAt, fest.endsAt, fest.allDay], ['2031-03-14T00:00:00.000Z', '2031-03-15T23:59:59.999Z', true]);
    const all = await list(N);
    assert.deepEqual(all.events.map(e => e.title), ['First', 'Title match', 'Festival', 'Late']);
    assert.deepEqual([all.canPost, all.canModerate], [true, false]);
    assert.equal((await list(M)).canModerate, true);
    // Read a day wider on both sides, for all-day events in other time zones.
    assert.deepEqual((await list(N, { from: at(2, 12), to: at(10) })).events.map(e => e.title), ['Title match', 'Festival']);
    assert.deepEqual((await list(N, { from: at(3), to: at(10) })).events.map(e => e.title), ['Festival']);
    for (const event of [first, late, fest]) assert.ok((await ask(M, 'calendar-delete', { id: event.id })).ok);
  });

  await t.test('answers count for everyone, and your own shows only to you', async () => {
    const counted = packet(N, 'calendar-changed');
    const going = await ask(B, 'calendar-rsvp', { id: match.id, status: 'going' });
    assert.deepEqual([going.event.mine, going.event.going], ['going', 1]);
    const { event } = await counted;
    assert.deepEqual([event.going, 'mine' in event], [1, false]);
    await ask(M, 'calendar-rsvp', { id: match.id, status: 'declined' });
    await ask(N, 'calendar-rsvp', { id: match.id, status: 'maybe' });
    await ask(M, 'calendar-rsvp', { id: match.id, status: 'going' });
    const detail = await ask(N, 'calendar-event', { id: match.id });
    assert.deepEqual([detail.event.mine, detail.event.going, detail.event.maybe], ['maybe', 2, 1]);
    assert.deepEqual(detail.attendees, [
      { userId: ben.id, name: 'ben', status: 'going' }, { userId: mod.id, name: 'Mod', status: 'going' }, { userId: ana.id, name: 'Ana', status: 'maybe' },
    ]);
    assert.deepEqual((await list(B)).events.map(e => e.mine), ['going']);
    const back = await ask(B, 'calendar-rsvp', { id: match.id, status: null });
    assert.deepEqual([back.event.mine, back.event.going], [null, 1]);
    assert.match((await ask(B, 'calendar-rsvp', { id: match.id, status: 'yes' })).error, /Invalid answer/);
    assert.match((await ask(B, 'calendar-rsvp', { id: 999999, status: 'going' })).error, /Event not found/);
  });

  await t.test('its creator or a moderator changes an event, and only the moderator is recorded', async () => {
    assert.match((await ask(B, 'calendar-update', { id: match.id, title: 'Mine' })).error, /only edit your own/);
    assert.match((await ask(B, 'calendar-delete', { id: match.id })).error, /only delete your own/);
    assert.equal((await stored(match.id)).title, 'Title match');
    const live = packet(B, 'calendar-changed');
    const renamed = (await ask(N, 'calendar-update', { id: match.id, title: 'Final' })).event;
    assert.deepEqual([renamed.title, renamed.startsAt, renamed.location, renamed.mine], ['Final', at(1, 19), 'Arena', 'maybe']);
    assert.equal((await live).event.title, 'Final');
    assert.equal((await ask(M, 'calendar-update', { id: match.id, startsAt: at(2, 19) })).event.endsAt, at(2, 20));
    const [own, other] = [await make(B, 'Own', at(6)), await make(B, 'Other', at(6))];
    for (const [client, event] of [[B, own], [M, other]]) {
      const gone = packet(N, 'calendar-removed');
      assert.deepEqual(await ask(client, 'calendar-delete', { id: event.id }), { ok: true });
      assert.deepEqual(await gone, { channelCode: code, id: event.id });
      assert.equal(await stored(event.id), undefined);
    }
    await drain(M);
    const rows = await db.prepare("SELECT actor_id, action, target_id, target_name, details FROM audit_log WHERE target_type = 'calendar_event' ORDER BY id").all();
    assert.deepEqual(rows.map(({ details, ...row }) => ({ ...row, ...JSON.parse(details) })), [
      { actor_id: mod.id, action: 'calendar_event_update', target_id: match.id, target_name: 'Ana', channel: 'Events', title: 'Final' },
      { actor_id: mod.id, action: 'calendar_event_delete', target_id: other.id, target_name: 'ben', channel: 'Events', title: 'Other' },
    ]);
  });

  await t.test('only people who reach the calendar use it or hear of it', async () => {
    const [away, admin] = [await connect(outsider.token), await connect(boss.token)];
    const { channel: gated, clients: [shut] } = await channelWith([mod], 'Gated', 'c0051002', { is_calendar: 1 });
    const { channel: chat } = await channelWith([ana], 'Chat', 'c0051003');
    const closed = (await ask(admin, 'calendar-create', { code: gated.code, title: 'Closed', startsAt: at(1) })).event;
    await db.prepare('UPDATE channels SET role_gate = ? WHERE id = ?').run(JSON.stringify({ mode: 'all', roles: [999999] }), gated.id);
    for (const [client, target, id] of [[away, code, match.id], [shut, gated.code, closed.id]]) {
      assert.match((await ask(client, 'calendar-events', { code: target, ...range })).error, /Calendar not found/);
      assert.match((await ask(client, 'calendar-create', { code: target, title: 'x', startsAt: at(1) })).error, /Calendar not found/);
      for (const [event, data] of [['calendar-event', {}], ['calendar-update', { title: 'x' }], ['calendar-delete', {}], ['calendar-rsvp', { status: 'going' }]]) {
        assert.match((await ask(client, event, { id, ...data })).error, /Event not found/, event);
      }
    }
    assert.match((await ask(N, 'calendar-events', { code: chat.code, ...range })).error, /Calendar not found/);
    assert.deepEqual([(await stored(match.id)).title, (await stored(closed.id)).title], ['Final', 'Closed']);
    // PostgreSQL also checks who is still allowed among those who have it open.
    const listeners = kind === 'postgres' ? [shut, away] : [away];
    assert.deepEqual(await heardDuring(listeners, async () => {
      for (const id of [closed.id, match.id]) assert.ok((await ask(admin, 'calendar-rsvp', { id, status: 'going' })).ok);
      assert.ok((await ask(admin, 'calendar-delete', { id: closed.id })).ok);
      await ask(admin, 'calendar-rsvp', { id: match.id, status: null });
    }), []);
  });

  await t.test('read-only and timeouts hold for events as for messages', async () => {
    const mine = await make(B, 'Before', at(4));
    await db.prepare('UPDATE channels SET read_only = 1 WHERE id = ?').run(channel.id);
    assert.equal((await list(B)).canPost, false);
    assert.match((await ask(B, 'calendar-create', { code, title: 'x', startsAt: at(4) })).error, /Only some members/);
    assert.match((await ask(B, 'calendar-update', { id: mine.id, title: 'x' })).error, /only edit your own/);
    assert.ok((await ask(B, 'calendar-rsvp', { id: match.id, status: 'going' })).ok);
    await db.prepare('UPDATE channels SET read_only = 0 WHERE id = ?').run(channel.id);
    await db.prepare("INSERT INTO mutes (user_id, muted_by, expires_at) VALUES (?, ?, '2999-01-01 00:00:00')").run(ben.id, boss.id);
    assert.equal((await list(B)).canPost, false);
    assert.match((await ask(B, 'calendar-create', { code, title: 'x', startsAt: at(4) })).error, /You are in a timeout/);
    assert.match((await ask(B, 'calendar-rsvp', { id: match.id, status: null })).error, /You are in a timeout/);
    assert.deepEqual(await ask(B, 'calendar-delete', { id: mine.id }), { ok: true });
    await db.prepare('DELETE FROM mutes WHERE user_id = ?').run(ben.id);
  });

  await t.test('changes made at the same moment are announced in the order they were saved', async () => {
    const admin = await connect(boss.token);
    const racer = await account('Racer');
    await db.prepare('INSERT INTO channel_members (channel_id, user_id) VALUES (?, ?)').run(channel.id, racer.id);
    const creator = await connect(racer.token);
    const event = await make(creator, 'Race', at(12));
    await drain(N);
    const heard = [];
    const listen = data => heard.push(data.event.title);
    N.on('calendar-changed', listen);
    const rename = (client, title) => ask(client, 'calendar-update', { id: event.id, title });
    const renames = async (between = async () => { /* no pause */ }) => {
      const first = rename(admin, 'by the admin');
      await between();
      return Promise.all([first, rename(creator, 'by its creator')]);
    };
    if (kind === 'postgres') {
      // The admin's change also goes on the audit log. Hold that up, so the
      // creator's change is saved while the admin's is still to be announced.
      let both;
      await db.withTransaction(async tx => {
        await tx.exec('LOCK TABLE audit_log IN EXCLUSIVE MODE');
        both = renames(async () => { while ((await stored(event.id)).title === 'Race') await wait(20); });
        await wait(500);
      });
      await both;
    } else {
      await renames();
    }
    await drain(N);
    assert.deepEqual(heard, ['by the admin', 'by its creator']);
    assert.equal((await stored(event.id)).title, 'by its creator');
    N.off('calendar-changed', listen);
  });

  await t.test('an event outlives the account that added it', async () => {
    const leaver = await account('Leaver');
    const { id } = await db.prepare(`INSERT INTO calendar_events (channel_id, created_by, title, starts_at, ends_at)
      VALUES (?, ?, 'Orphan', ?, ?) RETURNING id`).get(channel.id, leaver.id, at(9), at(10));
    await db.prepare('DELETE FROM users WHERE id = ?').run(leaver.id);
    const { event } = await ask(N, 'calendar-event', { id });
    assert.deepEqual([event.createdBy, event.creatorName], [null, null]);
    assert.ok((await ask(M, 'calendar-delete', { id })).ok);
  });
});

// Its own server, so the limits start empty. The filter's settings are saved
// before anyone connects, since SQLite's server keeps them for a while.
onBothServers('calendar limits', async (t, server) => {
  const { db, account, channelWith } = server;
  const { setting } = helpers(server);
  await setting('automod_enabled', 'true');
  await setting('automod_new_account_post_minutes', '30');
  await setting('automod_words', JSON.stringify([{ name: 'test', words: ['filteredword'], strikes: 0 }]));
  const poster = await account('Poster'), fresh = await account('Fresh'), other = await account('Writer');
  await db.prepare("UPDATE users SET created_at = '2020-01-01 00:00:00' WHERE id IN (?, ?)").run(poster.id, other.id);
  const { channel: { code }, clients: [client, newcomer, writer] } = await channelWith([poster, fresh, other], 'Limits', 'c0051004', { is_calendar: 1 });

  await t.test('adding events is limited like sending messages', async () => {
    const answers = [];
    for (let i = 0; i < 11; i++) answers.push(await ask(client, 'calendar-create', { code, title: `Event ${i}`, startsAt: at(i) }));
    assert.deepEqual(answers.map(a => !!a.ok), [...Array(10).fill(true), false]);
    assert.equal(answers.at(-1).error, 'Slow down a moment');
    assert.equal((await ask(client, 'calendar-update', { id: answers[0].event.id, title: 'x' })).error, 'Slow down a moment');
  });

  await t.test('a new account waits before adding events', async () => {
    const answer = await ask(newcomer, 'calendar-create', { code, title: 'Early', startsAt: at(1) });
    assert.match(answer.error || '', /New accounts can post in/);
    assert.equal((await ask(newcomer, 'calendar-events', { code, ...range })).canPost, false);
  });

  await t.test('the word filter refuses an event and says why', async () => {
    const mine = (await ask(writer, 'calendar-create', { code, title: 'Fine', startsAt: at(1) })).event;
    for (const field of ['title', 'location', 'description']) {
      const told = new Promise(resolve => writer.once('automod-refused', resolve));
      const why = emit(writer, 'calendar-create', 'error-msg', { code, title: 'x', startsAt: at(5), [field]: 'filteredword' });
      assert.match(await why, /word this server does not allow/);
      assert.deepEqual(await told, { surface: 'message' });
    }
    assert.deepEqual(await ask(writer, 'calendar-update', { id: mine.id, title: 'filteredword' }), { blocked: true });
    assert.equal((await db.prepare('SELECT title FROM calendar_events WHERE id = ?').get(mine.id)).title, 'Fine');
  });
});
