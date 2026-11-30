const admin = require('firebase-admin');
const fs = require('node:fs/promises');
const path = require('node:path');

const projectId = 'carniceros-fc-stats';
const seasonPath = 'carniceros_data/season_2026_2027';
const stateFilePath = path.join(__dirname, 'state.json');
const liveCollection = 'carniceros_live_sessions';
const otaUrl = 'https://carniceros-fc-stats.web.app/ota.json';
const ckanUrl = 'https://datos.madrid.es/api/3/action/package_show?id=211549-0-juegos-deportivos-actual';
const teamName = 'Carniceros FC';

admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId });
const db = admin.firestore();

async function send(topic, title, body, data = {}) {
  return admin.messaging().send({
    topic,
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
    android: { priority: 'high', notification: { channelId: 'carniceros_avisos', sound: 'default' } },
  });
}

function safeJSON(value) {
  try { return value ? JSON.parse(value) : null; } catch { return null; }
}

function score(events) {
  const active = events.filter((event) => event.status === 'active');
  return `${active.filter((event) => event.side === 'for').length}–${active.filter((event) => event.side === 'against').length}`;
}

function eventMessage(event, events, rival, type) {
  const isFor = event.side === 'for';
  const scorer = event.scorerName || (isFor ? teamName : rival);
  const at = `${event.minute || 0}′ · ${event.phase || 1}ª parte`;
  const scoreText = `${teamName} ${score(events)} ${rival}`;
  if (type === 'cancelled') return [`Gol anulado · ${isFor ? teamName : rival}`, `${scorer} · ${at} · ${scoreText}`];
  if (type === 'deleted') return ['Acción eliminada · Partido corregido', `${scorer} · ${at} · ${scoreText}`];
  if (type === 'corrected') return ['Acción corregida · Partido en directo', `${scorer}${event.assistName ? ` · Asiste ${event.assistName}` : ''} · ${at} · ${scoreText}`];
  return [isFor ? '¡GOOOL! · Carniceros FC' : `Gol de ${rival}`, `${scorer}${event.assistName ? ` · Asiste ${event.assistName}` : ''} · ${at} · ${scoreText}`];
}

function projectLive(sessions) {
  const output = {};
  for (const session of sessions) {
    const events = Array.isArray(session.events) ? session.events : [];
    output[session.sessionId] = {
      matchId: session.matchId || '', rival: session.rival || 'el rival', updatedAt: Number(session.updatedAt || 0),
      events: Object.fromEntries(events.filter((event) => event?.id).map((event) => [event.id, {
        ...event, history: undefined,
      }])),
    };
  }
  return output;
}

async function notifyLiveChanges(prior, current, initialized, deletionCutoff) {
  if (!initialized) return;
  const sent = new Set();
  for (const [sessionId, session] of Object.entries(current)) {
    const old = prior[sessionId] || { events: {} };
    const events = session.events || {};
    const activeEvents = Object.values(events);
    for (const [eventId, event] of Object.entries(events)) {
      const oldEvent = old.events?.[eventId];
      if (oldEvent && Number(event.revision || 0) <= Number(oldEvent.revision || 0)) continue;
      const type = event.status === 'cancelled' ? 'cancelled' : oldEvent ? 'corrected' : 'goal';
      const [title, body] = eventMessage(event, activeEvents, session.rival, type);
      await send('carniceros_live', title, `${body} · J${Number(String(session.matchId).replace(/^j/i, '')) || ''}`, {
        type: `goal_${type}`, matchId: session.matchId, eventId, revision: event.revision || 0,
      });
      sent.add(`${sessionId}:${eventId}`);
    }
  }
  for (const [sessionId, old] of Object.entries(prior)) {
    if (!current[sessionId] && Number(old.updatedAt || 0) < deletionCutoff) continue;
    const session = current[sessionId];
    const events = session?.events || {};
    const currentEvents = Object.values(events);
    const rival = session?.rival || old.rival || 'el rival';
    for (const [eventId, oldEvent] of Object.entries(old.events || {})) {
      if (events[eventId] || sent.has(`${sessionId}:${eventId}`)) continue;
      const [title, body] = eventMessage(oldEvent, currentEvents, rival, 'deleted');
      await send('carniceros_live', title, `${body} · El registro se ha actualizado.`, {
        type: 'goal_deleted', matchId: session?.matchId || old.matchId || '', eventId,
      });
    }
  }
}

function projectSeason(season = {}) {
  return {
    matches: Object.fromEntries((season.matches || []).map((item) => [item.id, {
      id: item.id, jornada: item.jornada, rival: item.rival,
      carnicerosScore: item.carnicerosScore ?? null, rivalScore: item.rivalScore ?? null,
      date: item.date, time: item.time, estado: item.estado, home: item.home,
      fieldNumber: item.fieldNumber, location: item.location, venueKey: item.venueKey,
      kit: item.kit, rivalKit: item.rivalKit, observaciones: item.observaciones,
    }])),
    fixtures: Object.fromEntries(Object.entries(season.leagueFixtures || {}).flatMap(([jornada, fixtures]) =>
      (fixtures || []).map((item) => [item.id, {
        ...item, jornada: item.jornada || Number(jornada),
      }]))),
    players: (season.players || []).map(({ id, displayName, fullName, type, position, dorsal, foot, isCaptain }) => ({ id, displayName, fullName, type, position, dorsal, foot, isCaptain })),
    stats: Object.fromEntries(Object.entries(season.stats || {}).map(([key, item]) => [key, {
      goals: Number(item?.goals || 0), assists: Number(item?.assists || 0), played: Boolean(item?.played),
    }])),
    competitionInfo: season.competitionInfo || null,
  };
}

async function notifySeasonChanges(previous, current) {
  if (!previous) return;
  const results = [];
  for (const [id, match] of Object.entries(current.matches)) {
    const old = previous.matches?.[id];
    if (!old) continue;
    const scoreChanged = match.carnicerosScore != null && match.rivalScore != null
      && (old.carnicerosScore !== match.carnicerosScore || old.rivalScore !== match.rivalScore);
    if (scoreChanged) results.push({
      title: old.carnicerosScore == null ? 'Resultado final · Carniceros FC' : 'Resultado corregido · Carniceros FC',
      body: `Carniceros FC ${match.carnicerosScore}–${match.rivalScore} ${match.rival} · Jornada ${match.jornada}`,
      data: { type: old.carnicerosScore == null ? 'result' : 'result_corrected', matchId: id },
    });
    const scheduleChanged = ['date', 'time', 'estado', 'home', 'fieldNumber', 'location', 'venueKey', 'kit', 'rivalKit', 'observaciones']
      .some((field) => old[field] !== match[field]);
    if (scheduleChanged) results.push({
      title: `Partido actualizado · Jornada ${match.jornada}`,
      body: `${match.home ? 'En casa' : 'Fuera'} · ${match.rival} · ${match.date || ''} ${match.time || ''} · ${match.location || ''}`.trim(),
      data: { type: 'match_schedule', matchId: id },
    });
  }
  for (const [id, fixture] of Object.entries(current.fixtures)) {
    if (fixture.homeTeam === teamName || fixture.awayTeam === teamName) continue;
    const old = previous.fixtures?.[id];
    if (!old) continue;
    const hasResult = fixture.homeScore != null && fixture.awayScore != null;
    const oldHasResult = old.homeScore != null && old.awayScore != null;
    if (hasResult && (!oldHasResult || old.homeScore !== fixture.homeScore || old.awayScore !== fixture.awayScore)) {
      results.push({
        title: oldHasResult ? 'Resultado corregido · Liga' : `Resultado de la jornada ${fixture.jornada}`,
        body: `${fixture.homeTeam} ${fixture.homeScore}–${fixture.awayScore} ${fixture.awayTeam}`,
        data: { type: oldHasResult ? 'result_corrected' : 'league_result', jornada: fixture.jornada, fixtureId: id },
      });
    }
    const scheduleChanged = ['date', 'time', 'field', 'estado'].some((field) => old[field] !== fixture[field]);
    if (scheduleChanged) results.push({
      title: `Calendario actualizado · Jornada ${fixture.jornada}`,
      body: `${fixture.homeTeam} – ${fixture.awayTeam} · ${fixture.date || ''} ${fixture.time || ''} · ${fixture.field || ''}`.trim(),
      data: { type: 'fixture', jornada: fixture.jornada, fixtureId: id },
    });
  }

  if (previous.players?.length && JSON.stringify(previous.players) !== JSON.stringify(current.players)) {
    results.push({ title: 'Plantilla actualizada', body: 'La plantilla de Carniceros FC ha cambiado.', data: { type: 'roster' } });
  }
  if (previous.competitionInfo && JSON.stringify(previous.competitionInfo) !== JSON.stringify(current.competitionInfo)) {
    results.push({ title: 'Información de la competición actualizada', body: 'Hay nuevos datos municipales. Abre la app para consultarlos.', data: { type: 'competition_info' } });
  }
  const changedStat = Object.keys(current.stats).find((key) => {
    const old = previous.stats?.[key] || { goals: 0, assists: 0 };
    const item = current.stats[key];
    return (old.goals !== item.goals || old.assists !== item.assists) && (item.goals || item.assists);
  });
  if (changedStat) results.push({ title: 'Acta actualizada', body: 'Se han corregido goles o asistencias de un partido.', data: { type: 'stat_corrected' } });
  for (const item of results.slice(0, 5)) await send('carniceros_competition', item.title, item.body, item.data);
}

function compareVersions(left, right) {
  const a = String(left || '0').replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  const b = String(right || '0').replace(/^v/i, '').split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) > (b[i] || 0)) return 1;
    if ((a[i] || 0) < (b[i] || 0)) return -1;
  }
  return 0;
}

async function checkExternalUpdates(state, initialized) {
  const [otaResponse, ckanResponse] = await Promise.all([
    fetch(`${otaUrl}?t=${Date.now()}`, { cache: 'no-store' }),
    fetch(ckanUrl, { cache: 'no-store' }),
  ]);
  const next = { ...state };
  if (otaResponse.ok) {
    const manifest = await otaResponse.json();
    if (manifest.version) {
      const oldCode = Number(state.nativeVersionCode || 0);
      const nextCode = Number(manifest.nativeVersionCode || 0);
      const isNew = initialized && state.appVersion && (compareVersions(manifest.version, state.appVersion) > 0 || nextCode > oldCode);
      if (isNew) {
        const apk = nextCode > oldCode;
        await send('carniceros_app', apk ? 'Nueva actualización de Carniceros FC' : 'La app tiene una nueva versión',
          apk ? `Ya está disponible la versión ${manifest.nativeVersionName || manifest.version}. Abre la app para actualizar.` : `Ya está disponible la versión ${manifest.version}. Abre la app para actualizar.`,
          { type: 'app_update', version: manifest.version, nativeVersionCode: nextCode });
      }
      next.appVersion = manifest.version;
      next.nativeVersionCode = nextCode;
    }
  }
  if (ckanResponse.ok) {
    const payload = await ckanResponse.json();
    const modified = String(payload?.result?.modified || '');
    if (modified) {
      if (initialized && state.officialModified && state.officialModified !== modified) {
        await send('carniceros_competition', 'Novedades de la competición', 'El Ayuntamiento ha actualizado calendario, resultados o clasificación. Abre la app para sincronizar los datos.', { type: 'official_competition' });
      }
      next.officialModified = modified;
    }
  }
  return next;
}

async function main() {
  let state = {};
  try {
    state = JSON.parse(await fs.readFile(stateFilePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const deletionCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const [activeSessions, recentSessions, seasonSnapshot] = await Promise.all([
    db.collection(liveCollection).where('status', 'in', ['ready', 'live', 'paused', 'halftime', 'fulltime']).limit(400).get(),
    db.collection(liveCollection).where('updatedAt', '>=', deletionCutoff).limit(400).get(),
    db.doc(seasonPath).get(),
  ]);
  const sessionDocs = new Map([...activeSessions.docs, ...recentSessions.docs].map((item) => [item.id, item]));
  const liveDocs = [...sessionDocs.values()];
  const initialized = Boolean(state.workerInitialized);
  const previousLive = state.live || {};
  const currentLiveData = projectLive(liveDocs.map((item) => ({ ...item.data(), sessionId: item.id })));
  const currentLive = JSON.parse(JSON.stringify(currentLiveData));
  const season = JSON.parse(JSON.stringify(projectSeason(seasonSnapshot.data() || {})));
  const previousSeason = safeJSON(state.seasonSnapshot);

  await notifyLiveChanges(previousLive, currentLive, initialized, deletionCutoff);
  await notifySeasonChanges(previousSeason, season);
  const external = await checkExternalUpdates(state, initialized);

  await fs.writeFile(stateFilePath, JSON.stringify({
    workerInitialized: true,
    live: currentLive,
    seasonSnapshot: JSON.stringify(season),
    ...external,
    workerCheckedAt: Date.now(),
  }));

  console.log(`Notification poll completed: ${liveDocs.length} live or recent registrations; ${Object.keys(season.fixtures).length} league fixtures.`);
}

main().catch((error) => {
  console.error('Notification poll failed:', error);
  process.exitCode = 1;
});
