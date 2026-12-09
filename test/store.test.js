'use strict';

const test = require('node:test');
const assert = require('node:assert');
const store = require('../lib/store');

// nur Aufschläger/Rückschläger vergleichen (ohne Positionen)
const sr = (x) => (x ? { server: x.server, receiver: x.receiver } : x);

const SF_3x21 = {
  numSets: 3,
  set_points: { end_points: 21, max_points: 30 },
  last_set_points: { end_points: 21, max_points: 30 },
};

function event(courts, matches, extra) {
  return Object.assign({ courts, matches, tournament_name: 'Muster Open', tournament_url: 'https://www.turnier.de/tournament/x/matches' }, extra);
}

const m1 = { _id: 'm1', n: 'HE U15 VF', p0: ['Max Mustermann'], p1: ['Tim Test'], s: [[21, 15], [4, 3]], sf: SF_3x21 };

test('Zählweise: Satzende, Verlängerung, 30. Punkt', () => {
  const r = store.score([[21, 19], [20, 22], [30, 29]], SF_3x21);
  assert.deepStrictEqual(r.sets.map((s) => s.winner), ['home', 'away', 'home']);
  assert.strictEqual(r.winner, 'home');
  assert.deepStrictEqual(r.setsWon, [2, 1]);
  assert.strictEqual(store.score([[21, 20]], SF_3x21).sets[0].winner, null);
});

test('Zählweise aus bup-Kurzform und 5x11', () => {
  const r = store.score([[11, 9], [11, 5], [11, 13]], '5x11_15');
  assert.strictEqual(r.bestOf, 5);
  assert.deepStrictEqual(r.setsWon, [2, 1]);
  assert.strictEqual(r.winner, null);
  assert.strictEqual(store.score([[15, 14]], '5x11_15').sets[0].winner, 'home');
});

test('Leerer Folgesatz nach Spielende wird ignoriert', () => {
  const r = store.score([[21, 10], [21, 12], [0, 0]], SF_3x21);
  assert.strictEqual(r.winner, 'home');
  assert.strictEqual(r.sets.length, 2);
});

test('Name ohne Runde (undefined) wird bereinigt', () => {
  assert.strictEqual(store.cleanName('HE U15 undefined'), 'HE U15');
  assert.strictEqual(store.cleanName('DD - Qualification R1'), 'DD Q R1');
});

test('tset + tupdate_match: live → beendet → Ergebnis bleibt nach Court-Freigabe', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }, { _id: 'c2', num: 2 }], [m1]), 't1');
  let v = store.view(s);
  assert.strictEqual(v.tournament.name, 'Muster Open');
  assert.deepStrictEqual(v.courts.map((c) => [c.num, c.match]), [['1', 'm1'], ['2', null]]);
  assert.strictEqual(v.matches[0].status, 'live');
  assert.strictEqual(v.matches[0].court, '1');

  assert.strictEqual(store.applyMatchUpdate(s, { _id: 'm1', s: [[21, 15], [4, 3]] }, 't2'), false, 'unverändert');
  assert.ok(store.applyMatchUpdate(s, { _id: 'm1', s: [[21, 15], [21, 18]] }, 't3'));
  let m = store.viewOne(s, 'm1');
  assert.strictEqual(m.status, 'finished');
  assert.strictEqual(m.winner, 'home');
  assert.strictEqual(m.finishedAt, 't3');

  // BTS gibt den Court frei – Spiel kommt nicht mehr mit
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: null }, { _id: 'c2', num: 2 }], []), 't4');
  v = store.view(s);
  m = v.matches.find((x) => x.id === 'm1');
  assert.strictEqual(m.status, 'finished');
  assert.strictEqual(m.court, null);
  assert.strictEqual(m.lastCourt, '1');
  assert.strictEqual(v.courts[0].last, 'm1');
});

test('Aufgerufenes, nie gespieltes Spiel verschwindet wieder', () => {
  const s = store.emptyStore();
  const called = { _id: 'm2', n: 'DE O19', p0: ['A B'], p1: ['C D'], sf: SF_3x21 };
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm2' }], [called]), 't1');
  assert.strictEqual(store.view(s).matches[0].status, 'called');
  store.applyTset(s, event([{ _id: 'c1', num: 1 }], []), 't2');
  assert.strictEqual(store.view(s).matches.length, 0);
});

test('Spiel ohne Sieger vom Court genommen → „ended“', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [m1]), 't1');
  store.applyTset(s, event([{ _id: 'c1', num: 1 }], []), 't2');
  const m = store.view(s).matches[0];
  assert.strictEqual(m.status, 'ended');
  assert.strictEqual(m.finishedAt, 't2');
});

test('Neuer Turniername verwirft alte Ergebnisse', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1 }], []), 't0');
  s.matches.old = { _id: 'old', n: 'X', p0: [], p1: [], s: [[21, 0], [21, 0]], finishedAt: 't0' };
  store.applyTset(s, event([{ _id: 'c1', num: 1 }], [], { tournament_name: 'Anderes Turnier' }), 't1');
  assert.deepStrictEqual(Object.keys(s.matches), []);
});

test('Logo wird übernommen und versioniert', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([], [], { tournament_logo: 'aGFsbG8=', tournament_logo_mime: 'image/png', tournament_logo_background_color: '#fff' }), 't1');
  const v = store.view(s);
  assert.match(v.tournament.logo, /^[0-9a-f]{12}$/);
  assert.strictEqual(v.tournament.logoBg, '#fff');
});

test('Unvollständige Daten werden abgelehnt', () => {
  const s = store.emptyStore();
  assert.throws(() => store.applyTset(s, { courts: [] }, 't'));
  assert.throws(() => store.applyTset(s, event([{ num: 1 }], []), 't'));
  assert.throws(() => store.applyMatchUpdate(s, {}, 't'));
});

test('Gespeicherter Stand: eigenes Format wird übernommen, fremdes verworfen', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [m1]), 't1');
  const back = store.restore(JSON.parse(JSON.stringify(s)));
  assert.deepStrictEqual(store.view(back), store.view(s));
  // state.json des CourtSpot-Tickers
  assert.throws(() => store.restore({ spiele: [], courts: [{ AnzeigeID: 1 }], verwaltung: {} }));
  assert.throws(() => store.restore(null));
  // Courts ohne Nummer werden ignoriert statt abzustürzen
  const odd = store.restore({ tournament: {}, courts: [{ AnzeigeID: 1 }, { num: '2' }], matches: {} });
  assert.deepStrictEqual(store.view(odd).courts.map((c) => c.num), ['2']);
});

test('Aufschlag: ohne BTS-Erweiterung keine Angabe', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [m1]), 't1');
  assert.strictEqual(store.view(s).matches[0].service, null);
});

test('Aufschlag im Einzel: Team bestimmt Aufschläger', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [Object.assign({}, m1, { ts: false, pe: [true, true], d: false })]), 't1');
  assert.deepStrictEqual(sr(store.viewOne(s, 'm1').service), {
    server: { side: 'away', player: 0 }, receiver: { side: 'home', player: 0 },
  });
});

test('Aufschlag im Doppel: Position aus Spielstand und Feldseite (wie BTS)', () => {
  const s = store.emptyStore();
  const dbl = { _id: 'd1', n: 'HD O19', p0: ['A A', 'B B'], p1: ['C C', 'D D'], s: [[0, 0]], sf: SF_3x21, d: true, ts: true, pe: [true, true] };
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'd1' }], [dbl]), 't1');
  // 0:0, Heim schlägt auf, Spieler 1 steht rechts (gerade) → Spieler 1 schlägt auf, Gegner-Spieler 1 nimmt an
  assert.deepStrictEqual(sr(store.viewOne(s, 'd1').service), {
    server: { side: 'home', player: 0 }, receiver: { side: 'away', player: 0 },
  });
  // Heim gewinnt den Ballwechsel → 1:0, Aufschläger wechselt das Feld (pe[0] kippt)
  assert.ok(store.applyMatchUpdate(s, { _id: 'd1', s: [[1, 0]], ts: true, pe: [false, true] }, 't2'));
  assert.deepStrictEqual(sr(store.viewOne(s, 'd1').service), {
    server: { side: 'home', player: 0 }, receiver: { side: 'away', player: 1 },
  });
  // Gast gewinnt → 1:1, Aufschlag Gast, ungerade → Spieler im linken Feld
  assert.ok(store.applyMatchUpdate(s, { _id: 'd1', s: [[1, 1]], ts: false, pe: [false, true] }, 't3'));
  assert.deepStrictEqual(sr(store.viewOne(s, 'd1').service), {
    server: { side: 'away', player: 1 }, receiver: { side: 'home', player: 0 },
  });
  // Nur Aufschlag geändert (Punktestand gleich) zählt auch als Änderung
  assert.ok(store.applyMatchUpdate(s, { _id: 'd1', s: [[1, 1]], ts: true, pe: [false, true] }, 't4'));
  // Satzende: Spieler unbekannt, Team bleibt
  store.applyMatchUpdate(s, { _id: 'd1', s: [[21, 1]], ts: true, pe: [false, true] }, 't5');
  assert.deepStrictEqual(sr(store.viewOne(s, 'd1').service), {
    server: { side: 'home', player: null }, receiver: { side: 'away', player: null },
  });
  // Spielende: keine Anzeige
  store.applyMatchUpdate(s, { _id: 'd1', s: [[21, 1], [21, 3]], ts: true, pe: [false, true] }, 't6');
  assert.strictEqual(store.viewOne(s, 'd1').service, null);
});

test('Ältere BTS-Versionen: Zählweise als c („5x11_15“)', () => {
  const s = store.emptyStore();
  const old = { _id: 'o1', n: 'HE', p0: ['A A'], p1: ['B B'], s: [[11, 5], [11, 7], [11, 9]], c: '5x11_15' };
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'o1' }], [old]), 't1');
  const m = store.viewOne(s, 'o1');
  assert.strictEqual(m.bestOf, 5);
  assert.strictEqual(m.winner, 'home');
});

test('Erkennt, ob BTS die Aufschlag-Erweiterung hat', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([], []), 't0');
  assert.strictEqual(store.view(s).btsExtension, null, 'ohne Spiele nicht erkennbar');
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [m1]), 't1');
  assert.strictEqual(store.view(s).btsExtension, false);
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [Object.assign({}, m1, { ts: true, pe: [true, true] })]), 't2');
  assert.strictEqual(store.view(s).btsExtension, true);
  assert.strictEqual(store.view(store.restore(JSON.parse(JSON.stringify(s)))).btsExtension, true);
});

test('Positionen für die Spielfeld-Ansicht', () => {
  const s = store.emptyStore();
  const dbl = { _id: 'd1', n: 'HD', p0: ['A A', 'B B'], p1: ['C C', 'D D'], s: [[3, 2]], sf: SF_3x21, d: true, ts: false, pe: [true, false] };
  const sgl = { _id: 's1', n: 'HE', p0: ['E E'], p1: ['F F'], s: [[4, 7]], sf: SF_3x21, d: false, ts: false };
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'd1' }, { _id: 'c2', num: 2, match_id: 's1' }], [dbl, sgl]), 't1');
  const d = store.viewOne(s, 'd1').service;
  assert.deepStrictEqual(d.positions, { home: ['R', 'L'], away: ['L', 'R'] });
  // Gast schlägt bei 2 (gerade) aus dem rechten Feld auf → Spieler 2 (steht rechts); Heim nimmt rechts an → Spieler 1
  assert.deepStrictEqual([d.server.player, d.receiver.player], [1, 0]);
  // Einzel: Aufschläger hat 7 (ungerade) → beide im linken Feld
  assert.deepStrictEqual(store.viewOne(s, 's1').service.positions, { home: ['L'], away: ['L'] });
});

test('Seitenwahl: Heim links, Wechsel nach jedem Satz und bei 11 im Entscheidungssatz', () => {
  const s = store.emptyStore();
  const left = (score) => {
    store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'x' }],
      [{ _id: 'x', n: 'HE', p0: ['A A'], p1: ['B B'], s: score, sf: SF_3x21 }]), 't');
    return store.viewOne(s, 'x').homeLeft;
  };
  assert.strictEqual(left([]), true, 'vor dem ersten Punkt');
  assert.strictEqual(left([[10, 8]]), true, '1. Satz');
  assert.strictEqual(left([[21, 8]]), false, 'nach dem 1. Satz (Pause)');
  assert.strictEqual(left([[21, 8], [3, 4]]), false, '2. Satz');
  assert.strictEqual(left([[21, 8], [15, 21]]), true, 'Pause vor dem 3. Satz');
  assert.strictEqual(left([[21, 8], [15, 21], [10, 7]]), true, '3. Satz vor 11');
  assert.strictEqual(left([[21, 8], [15, 21], [11, 7]]), false, '3. Satz ab 11');
  assert.strictEqual(left([[21, 8], [15, 21], [21, 17]]), false, 'Spielende');
});

test('Erweiterung v2: Vereine, Spieldauer und die nächsten Spiele', () => {
  const s = store.emptyStore();
  const live = Object.assign({}, m1, { ts: true, pe: [true, true], d: false, c0: ['TV Metjendorf'], c1: ['BC Oldenburg'], dur: 60000 });
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [live], {
    upcoming: [
      { _id: 'u1', n: 'HD U19 undefined', p0: ['A A', 'B B'], p1: ['C C', 'D D'], c0: ['X', 'X'], c1: ['Y', 'Y'], t: '14:30', dt: '2026-11-01', st: 'preparation', mn: 7 },
      { _id: 'u2', n: 'DE', p0: ['E E'], p1: ['F F'], t: '15:00', st: 'scheduled' },
    ],
  }), '2026-11-01T10:00:00.000Z');
  let v = store.view(s);
  assert.deepStrictEqual(v.matches[0].homeClubs, ['TV Metjendorf']);
  assert.strictEqual(v.upcoming.length, 2);
  assert.deepStrictEqual(v.upcoming[0], {
    id: 'u1', name: 'HD U19', home: ['A A', 'B B'], away: ['C C', 'D D'], homeClubs: ['X', 'X'], awayClubs: ['Y', 'Y'],
    time: '14:30', date: '2026-11-01', state: 'preparation', num: '7', drawId: null, homeNations: ['', ''], awayNations: ['', ''],
  });
  // Spieldauer aus BTS (bup), sobald das Spiel beendet ist
  assert.strictEqual(v.matches[0].duration, null, 'läuft noch');
  store.applyMatchUpdate(s, { _id: 'm1', s: [[21, 15], [21, 18]], ts: true, pe: [true, true], dur: 1860000 }, '2026-11-01T10:31:00.000Z');
  assert.strictEqual(store.viewOne(s, 'm1').duration, 1860000);
  // gespeicherter Stand behält die nächsten Spiele
  assert.strictEqual(store.view(store.restore(JSON.parse(JSON.stringify(s)))).upcoming.length, 2);
  // BTS ohne Erweiterung v2 → keine nächsten Spiele
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [m1]), 't');
  assert.strictEqual(store.view(s).upcoming, null);
});

test('Spieldauer ohne BTS-Erweiterung: vom ersten Spielstand bis Spielende', () => {
  const s = store.emptyStore();
  store.applyTset(s, event([{ _id: 'c1', num: 1, match_id: 'm1' }], [Object.assign({}, m1, { s: [[1, 0]] })]), '2026-11-01T10:00:00.000Z');
  store.applyMatchUpdate(s, { _id: 'm1', s: [[21, 15], [21, 18]] }, '2026-11-01T10:25:00.000Z');
  assert.strictEqual(store.viewOne(s, 'm1').duration, 25 * 60000);
});

test('Zeitplan: Ansetzung wird gemerkt, bis das Spiel aufgerufen wird', () => {
  const s = store.emptyStore();
  const up = { _id: 'u1', n: 'HE', p0: ['A'], p1: ['B'], t: '14:20', dt: '2026-10-29', st: 'scheduled' };
  store.applyTset(s, { courts: [{ _id: 'c1', num: 1 }], matches: [], upcoming: [up] }, '2026-10-29T12:00:00.000Z');
  assert.deepStrictEqual(s.planned.u1, { time: '14:20', date: '2026-10-29' });
  store.applyTset(s, {
    courts: [{ _id: 'c1', num: 1, match_id: 'u1' }],
    matches: [{ _id: 'u1', n: 'HE', p0: ['A'], p1: ['B'], s: [] }],
    upcoming: [],
  }, '2026-10-29T13:45:00.000Z');
  const m = store.view(s).matches[0];
  assert.deepStrictEqual(m.planned, { time: '14:20', date: '2026-10-29' });
  assert.strictEqual(m.calledAt, '2026-10-29T13:45:00.000Z');
  assert.strictEqual(m.doubles, false);
  assert.strictEqual(s.planned.u1, undefined);
  // bleibt nach Neustart erhalten
  const r = store.restore(JSON.parse(JSON.stringify(s)));
  assert.deepStrictEqual(store.view(r).matches[0].planned, { time: '14:20', date: '2026-10-29' });
});

test('Aufschlagfeld auch ohne Positionen im Doppel', () => {
  const s = store.emptyStore();
  store.applyTset(s, {
    courts: [{ _id: 'c1', num: 1, match_id: 'm' }],
    matches: [{ _id: 'm', n: 'MX', p0: ['A', 'B'], p1: ['C', 'D'], s: [[21, 14], [21, 20]], sf: SF_3x21, d: true, ts: true }],
  }, '2026-10-29T10:00:00.000Z');
  const sv = store.view(s).matches[0].service;
  assert.strictEqual(sv.server.side, 'home');
  assert.strictEqual(sv.server.player, null);
  assert.strictEqual(sv.positions, null);
  assert.strictEqual(sv.serveCourt, 'L');   // 21 Punkte: ungerade → linkes Feld
});

test('Positionen im Doppel fortschreiben, wenn BTS sie nicht mitschickt', () => {
  const s = store.emptyStore();
  store.applyTset(s, {
    courts: [{ _id: 'c1', num: 1, match_id: 'm' }],
    matches: [{ _id: 'm', n: 'HD', p0: ['A', 'B'], p1: ['C', 'D'], s: [[0, 0]], sf: SF_3x21, d: true, ts: true, pe: [true, true] }],
  }, '2026-10-29T10:00:00.000Z');
  const sv = () => store.view(s).matches[0].service;
  assert.deepStrictEqual(sr(sv()), { server: { side: 'home', player: 0 }, receiver: { side: 'away', player: 0 } });
  // Heim punktet bei eigenem Aufschlag: A wechselt nach links und schlägt wieder auf (1 = ungerade)
  store.applyMatchUpdate(s, { _id: 'm', s: [[1, 0]], ts: true, pe: null }, '2026-10-29T10:01:00.000Z');
  assert.deepStrictEqual(sr(sv()), { server: { side: 'home', player: 0 }, receiver: { side: 'away', player: 1 } });
  assert.strictEqual(store.view(s).matches[0].posFrom, 'derived');
  // Gast gewinnt den Ballwechsel: Aufschlagwechsel, niemand wechselt das Feld; Gast hat 1 → linkes Feld
  store.applyMatchUpdate(s, { _id: 'm', s: [[1, 1]], ts: false, pe: null }, '2026-10-29T10:02:00.000Z');
  assert.deepStrictEqual(sr(sv()), { server: { side: 'away', player: 1 }, receiver: { side: 'home', player: 0 } });
  // neuer Satz: Positionen wieder unbekannt
  store.applyMatchUpdate(s, { _id: 'm', s: [[21, 1], [0, 0]], ts: true, pe: null }, '2026-10-29T10:03:00.000Z');
  assert.strictEqual(sv().server.player, null);
  assert.strictEqual(store.view(s).matches[0].posFrom, 'missing');   // BTS hat keine Positionen gespeichert
  store.applyMatchUpdate(s, { _id: 'm', s: [[21, 1], [1, 0]], ts: true, pe: [null, null] }, '2026-10-29T10:04:00.000Z');
  assert.strictEqual(store.view(s).matches[0].posFrom, 'empty');     // bup kennt sie nicht (nicht ausgewählt)
  store.applyMatchUpdate(s, { _id: 'm', s: [[21, 1], [2, 0]], ts: true, pe: [[true, true], [false, true]] }, '2026-10-29T10:05:00.000Z');
  assert.strictEqual(store.view(s).matches[0].posFrom, 'invalid');   // fremdes Format (Simulation)
});

test('Erweiterung v3: Felder für die Turnierbäume', () => {
  const s = store.emptyStore();
  const dm = (id, pl, extra) => Object.assign({
    _id: id, di: 7, dn: 'HE O19', en: 'HE O19', sn: 'Hauptfeld', r: 'HF', mn: Number(id.slice(1)), pl,
    p0: ['A'], p1: ['B'], c0: ['X'], c1: ['Y'], s: null, w: null, st: 'scheduled',
  }, extra);
  store.applyTset(s, {
    xv: 3,
    courts: [{ _id: 'c1', num: 1, match_id: 'm1' }],
    matches: [{ _id: 'm1', n: 'HE O19 HF', p0: ['A'], p1: ['B'], s: [[3, 2]], ts: true, pe: [true, true], di: 7 }],
    upcoming: [],
    draws: [
      dm('m1', 5, { f1: 1, f2: 2, wt: 7 }),
      dm('m2', 6, { f1: 3, f2: 4, wt: 7, s: [[21, 10], [21, 0]], w: true, st: 'finished' }),
      dm('m3', 7, { r: 'Finale', f1: 5, f2: 6, p0: [], p1: ['A'] }),
    ],
  }, '2026-11-14T10:00:00.000Z');
  const v = store.view(s);
  assert.strictEqual(v.btsExtVersion, 3);
  assert.strictEqual(v.btsExtLatest, 4);
  assert.ok(v.drawsVersion);
  assert.strictEqual(v.matches[0].drawId, '7');
  const d = store.drawsView(s).draws;
  assert.strictEqual(d.length, 1);
  assert.strictEqual(d[0].name, 'HE O19');
  assert.strictEqual(d[0].matches.length, 3);
  const m2 = d[0].matches.find((m) => m.id === 'm2');
  assert.strictEqual(m2.winner, 'home');
  assert.deepStrictEqual(m2.sets, [{ home: 21, away: 10 }, { home: 21, away: 0 }]);
  assert.strictEqual(m2.winnerTo, '7');
  // bleibt nach Neustart erhalten
  const r = store.restore(JSON.parse(JSON.stringify(s)));
  assert.strictEqual(store.drawsView(r).draws.length, 1);
  // ältere Erweiterung (v2) ohne Felder
  const s2 = store.emptyStore();
  store.applyTset(s2, { courts: [{ _id: 'c1', num: 1, match_id: 'm1' }], matches: [{ _id: 'm1', p0: ['A'], p1: ['B'], ts: true }], upcoming: [] }, '2026-11-14T10:00:00.000Z');
  assert.strictEqual(store.view(s2).btsExtVersion, 2);
  assert.strictEqual(store.drawsView(s2).draws, null);
});

test('Erweiterung v4: Nationen je Spieler, sonst aus dem Vereinsfeld', () => {
  const s = store.emptyStore();
  store.applyTset(s, {
    xv: 4,
    courts: [{ _id: 'c1', num: 1, match_id: 'm1' }, { _id: 'c2', num: 2, match_id: 'm2' }],
    matches: [
      { _id: 'm1', n: 'HD', p0: ['A', 'B'], p1: ['C', 'D'], ts: true, c0: ['TV X', 'TV X'], c1: ['DEN', 'DEN'], n0: ['GER', 'ger'], n1: ['DEN', ''] },
      { _id: 'm2', n: 'HE', p0: ['E'], p1: ['F'], ts: true, c0: ['ENG'], c1: ['BC Y'] },
    ],
  }, '2026-11-14T10:00:00.000Z');
  const v = store.view(s);
  assert.strictEqual(v.btsExtVersion, 4);
  const m1 = v.matches.find((m) => m.id === 'm1');
  assert.deepStrictEqual(m1.homeNations, ['GER', 'GER']);
  assert.deepStrictEqual(m1.awayNations, ['DEN', '']);
  const m2 = v.matches.find((m) => m.id === 'm2');
  assert.deepStrictEqual(m2.homeNations, ['ENG']);   // ältere Erweiterung: Ländercode statt Verein
  assert.deepStrictEqual(m2.awayNations, ['']);
});

test('Ergebnisse aus den Feldern: auch nicht live gesehene Spiele', () => {
  const s = store.emptyStore();
  store.applyTset(s, {
    xv: 4,
    courts: [{ _id: 'c1', num: 1, match_id: 'm1' }],
    matches: [{ _id: 'm1', n: 'HE R16', p0: ['A'], p1: ['B'], s: [[21, 10], [21, 9]], ts: true, di: 7 }],
    upcoming: [],
    draws: [
      { _id: 'm1', di: 7, dn: 'HE', en: 'HE', r: 'R16', mn: 1, pl: 1, p0: ['A'], p1: ['B'], s: [[21, 10], [21, 9]], w: true, st: 'finished' },
      { _id: 'm2', di: 7, dn: 'HE', en: 'HE', r: 'R16', mn: 2, pl: 2, p0: ['C'], p1: ['D'], s: [[10, 21], [21, 19], [18, 21]], w: false, st: 'finished', t: '10:30', dt: '2026-11-14', ss: 'normal' },
      { _id: 'm3', di: 7, dn: 'HE', en: 'HE', r: 'VF', mn: 3, pl: 3, p0: ['A'], p1: [], s: null, w: null, st: 'scheduled' },
    ],
  }, '2026-11-14T10:00:00.000Z');
  const v = store.view(s);
  assert.strictEqual(v.matches.length, 2);   // m1 live, m2 aus dem Feld, m3 offen → nicht
  const m2 = v.matches.find((m) => m.id === 'm2');
  assert.strictEqual(m2.source, 'bts');
  assert.strictEqual(m2.status, 'finished');
  assert.strictEqual(m2.winner, 'away');
  assert.deepStrictEqual(m2.setsWon, [1, 2]);
  assert.strictEqual(m2.name, 'HE R16');
  assert.strictEqual(m2.date, '2026-11-14');
  // künftiges Format: Felder mit Knoten
  const s2 = store.emptyStore();
  store.applyTset(s2, { xv: 10, courts: [{ _id: 'c1', num: 1 }], matches: [], upcoming: [], draws: [
    { id: '9', name: 'DE', event: 'DE', nodes: [
      { pl: 1, is_match: false, bye: true, p0: ['X'], p1: [], wt: 3 },
      { _id: 'k2', pl: 2, is_match: true, r: 'R16', p0: ['Y'], p1: ['Z'], s: [[21, 5], [21, 5]], w: true, wt: 3, end_ts: 1763110800000 },
      { _id: 'k3', pl: 3, is_match: true, r: 'VF', f1: 1, f2: 2, p0: ['X'], p1: ['Y'] },
    ] },
  ] }, '2026-11-14T10:00:00.000Z');
  const d = store.drawsView(s2).draws[0];
  assert.strictEqual(d.matches.length, 3);
  assert.strictEqual(d.matches.find((m) => m.planning === '1').bye, true);
  const r = store.view(s2).matches.find((m) => m.id === 'k2');
  assert.ok(r.finishedAt);
});

test('Als Nächstes: angesetzte Spiele mit offener Seite aus den Feldern, mit Platzhalter', () => {
  const s = store.emptyStore();
  const dm = (id, pl, extra) => Object.assign({
    _id: id, di: 7, dn: 'HE O19', en: 'HE O19', sn: 'Hauptfeld', r: 'HF', mn: Number(id.slice(1)), pl,
    p0: ['A'], p1: ['B'], c0: ['X'], c1: ['Y'], s: null, w: null, st: 'scheduled', t: '12:00',
  }, extra);
  store.applyTset(s, {
    xv: 4, courts: [{ _id: 'c1', num: 1, match_id: 'm1' }],
    matches: [{ _id: 'm1', n: 'HE O19 HF', p0: ['A'], p1: ['B'], s: [[3, 2]] }],
    upcoming: [{ _id: 'm9', n: 'HE O19 Spiel', p0: ['C'], p1: ['D'], t: '11:00', st: 'scheduled', mn: 9 }],
    draws: [
      dm('m1', 5, { f1: 1, f2: 2, wt: 7 }),
      dm('m2', 6, { f1: 3, f2: 4, wt: 7, lt: 8, s: [[21, 10], [21, 0]], w: true, st: 'finished' }),
      dm('m3', 7, { r: 'Finale', f1: 5, f2: 6, p0: [], p1: ['A'], st: 'incomplete', t: '14:00' }),
      dm('m4', 8, { r: 'Platz 3', f1: 5, f2: 6, p0: [], p1: [], st: 'incomplete', t: null }),
    ],
  }, '2026-11-14T10:00:00.000Z');
  const up = store.view(s).upcoming;
  assert.deepStrictEqual(up.map((u) => u.id), ['m9', 'm3']);   // m4 ohne Zeit nicht
  const f = up[1];
  assert.strictEqual(f.homeTbd, 'Sieger Spiel 1');
  assert.strictEqual(f.awayTbd, null);
  assert.deepStrictEqual(f.away, ['A']);
  assert.strictEqual(f.name, 'HE O19 Finale');
});

test('Ergebnisse löschen: auch Ergebnisse aus den Feldern bleiben weg, Court-Spiel bleibt', () => {
  const s = store.emptyStore();
  const dm = (id, extra) => Object.assign({
    _id: id, di: 7, dn: 'HE', en: 'HE', sn: 'Hauptfeld', r: 'VF', mn: Number(id.slice(1)), pl: Number(id.slice(1)),
    p0: ['A'], p1: ['B'], s: [[21, 10], [21, 5]], w: true, st: 'finished',
  }, extra);
  const ev = {
    xv: 4, tournament_name: 'T', courts: [{ _id: 'c1', num: 1, match_id: 'm1' }],
    matches: [{ _id: 'm1', n: 'HE VF', p0: ['A'], p1: ['B'], s: [[3, 2]] }],
    upcoming: [], draws: [dm('m1', { s: null, w: null, st: 'oncourt' }), dm('m2'), dm('m3')],
  };
  store.applyTset(s, ev, '2026-11-14T10:00:00.000Z');
  assert.deepStrictEqual(store.view(s).matches.map((m) => m.id).sort(), ['m1', 'm2', 'm3']);
  store.resetResults(s);
  store.applyTset(s, ev, '2026-11-14T10:01:00.000Z');   // BTS schickt die Felder erneut
  assert.deepStrictEqual(store.view(s).matches.map((m) => m.id), ['m1']);
  // neues Ergebnis nach dem Löschen erscheint wieder
  ev.draws.push(dm('m4'));
  store.applyTset(s, ev, '2026-11-14T10:02:00.000Z');
  assert.deepStrictEqual(store.view(s).matches.map((m) => m.id).sort(), ['m1', 'm4']);
  // überlebt Neustart
  const r = store.restore(JSON.parse(JSON.stringify(s)));
  assert.deepStrictEqual(store.view(r).matches.map((m) => m.id).sort(), ['m1', 'm4']);
});

test('Alles bereinigen: Courts, Felder, Als Nächstes weg; BTS baut neu auf, alte Ergebnisse bleiben ausgeblendet', () => {
  const s = store.emptyStore();
  const dm = (id, extra) => Object.assign({
    _id: id, di: 7, dn: 'HE', en: 'HE', sn: 'Hauptfeld', r: 'VF', mn: Number(id.slice(1)), pl: Number(id.slice(1)),
    p0: ['A'], p1: ['B'], s: [[21, 10], [21, 5]], w: true, st: 'finished',
  }, extra);
  const ev = {
    xv: 4, tournament_name: 'T', courts: [{ _id: 'c1', num: 1, match_id: 'm1' }],
    matches: [{ _id: 'm1', n: 'HE VF', p0: ['A'], p1: ['B'], s: [[3, 2]] }],
    upcoming: [{ _id: 'm9', n: 'HE HF', p0: ['C'], p1: ['D'], t: '12:00', st: 'scheduled' }],
    draws: [dm('m1', { s: null, w: null, st: 'oncourt' }), dm('m2')],
  };
  store.applyTset(s, ev, '2026-11-14T10:00:00.000Z');
  store.resetResults(s, true);
  let v = store.view(s);
  assert.deepStrictEqual([v.courts.length, v.matches.length, v.upcoming, v.drawsVersion], [0, 0, null, null]);
  assert.strictEqual(v.tournament.name || '', '');
  assert.strictEqual(v.btsExtVersion, null);
  store.applyTset(s, ev, '2026-11-14T10:01:00.000Z');
  v = store.view(s);
  assert.deepStrictEqual(v.matches.map((m) => m.id), ['m1']);   // m2 bleibt ausgeblendet
  assert.strictEqual(v.courts.length, 1);
  assert.strictEqual(v.upcoming.length, 1);
  assert.ok(v.drawsVersion);
  assert.strictEqual(v.tournament.name, 'T');
});
