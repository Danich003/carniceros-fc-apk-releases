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
const halfDuration = 25 * 60 * 1000;
const liveTopic = 'carniceros_live';

admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId });
const db = admin.firestore();

async function send(topic, title, body, data = {}, { validateOnly = false, tag } = {}) {
  return admin.messaging().send({
    topic,
    notification: { title, body },
    data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)])),
    android: { priority: 'high', notification: { channelId: 'carniceros_avisos', sound: 'default', ...(tag ? { tag } : {}) } },
  }, validateOnly);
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
  const index = (events) => Object.fromEntries(
    (Array.isArray(events) ? events : []).filter((event) => event?.id).map((event) => [event.id, event]),
  );
  return Object.fromEntries(sessions.map((session) => [session.sessionId, {
    ...session,
    rival: session.rival || 'el rival',
    events: index(session.events),
    actions: index(session.actions),
  }]));
}

function liveCheckpoint(current) {
  const compact = (events) => Object.fromEntries(Object.values(events).map((event) => [event.id, {
    revision: event.revision || 0, status: event.status, side: event.side,
    type: event.type, phase: event.phase, minute: event.minute, updatedAt: event.updatedAt,
  }]));
  return Object.fromEntries(Object.entries(current).map(([id, session]) => [id, {
    events: compact(session.events),
    actions: compact(session.actions),
    phaseStartedAt: session.phaseStartedAt,
    phaseEndedAt: session.phaseEndedAt,
  }]));
}

function actionMessage(action, type, rival) {
  const label = { yellow_card: 'Tarjeta amarilla', red_card: 'Tarjeta roja', injury: 'Retirada por lesión' }[action.type] || 'Acción';
  const prefix = { cancelled: 'Acción anulada', corrected: 'Acción corregida', deleted: 'Acción eliminada' }[type];
  return [
    prefix ? `${prefix} · ${label}` : `${label} · ${teamName}`,
    [action.playerName, `${action.minute || 0}′ · ${action.phase || 1}ª parte`, rival].filter(Boolean).join(' · '),
  ];
}

function markHalfDeadlines(session, old, now) {
  session.phaseStartedAt = { ...old.phaseStartedAt, ...session.phaseStartedAt };
  session.phaseEndedAt = { ...old.phaseEndedAt, ...session.phaseEndedAt };
  const phase = session.phase === 2 ? 2 : 1;
  if (session.status === 'live' && typeof session.startedAt === 'number') {
    session.phaseStartedAt[phase] ||= session.startedAt;
    const saved = Number(session.elapsedByPhase?.[phase] ?? session.elapsedSeconds ?? 0);
    const deadline = session.startedAt + Math.max(0, halfDuration - saved * 1000);
    if (now >= deadline) session.phaseEndedAt[phase] ||= deadline;
  }
  for (const part of [1, 2]) {
    if (Number(session.elapsedByPhase?.[part]) >= halfDuration / 1000) {
      session.phaseEndedAt[part] ||= session.updatedAt;
    }
  }
}

async function notifyLiveChanges(prior, current, initialized, deliver, now) {
  for (const [sessionId, session] of Object.entries(current)) {
    const old = prior[sessionId] || {};
    markHalfDeadlines(session, old, now);
    if (!initialized) continue;

    const notices = [];
    const goals = Object.values(session.events);
    const jornada = session.jornada || Number(String(session.matchId).replace(/^j/i, ''));
    const suffix = jornada ? ` · J${jornada}` : '';
    const queue = (key, at, title, body, data) => notices.push({ key, at, title, body: body + suffix, data });

    for (const phase of [1, 2]) {
      const start = session.phaseStartedAt[phase];
      const end = session.phaseEndedAt[phase];
      const part = phase === 1 ? 'primera' : 'segunda';
      if (start && !old.phaseStartedAt?.[phase]) {
        queue(`half:${phase}:start`, start, `Empieza la ${part} parte · Carniceros FC`, session.rival,
          { type: 'half_started', phase });
      }
      if (end && !old.phaseEndedAt?.[phase]) {
        queue(`half:${phase}:end`, end, phase === 1 ? 'Descanso · Carniceros FC' : 'Final del partido · Carniceros FC',
          `${teamName} ${score(goals)} ${session.rival}`, { type: phase === 1 ? 'half_ended' : 'match_fulltime', phase });
      }
    }

    for (const field of ['events', 'actions']) {
      const isGoal = field === 'events';
      const items = session[field];
      const previous = old[field] || {};
      const kind = isGoal ? 'goal' : 'match_action';
      const describe = (event, type) => isGoal
        ? eventMessage(event, goals, session.rival, type)
        : actionMessage(event, type, session.rival);
      for (const [id, event] of Object.entries(items)) {
        const priorEvent = previous[id];
        const revision = Number(event.revision || 0);
        if (priorEvent && revision <= Number(priorEvent.revision || 0)) continue;
        const type = event.status === 'cancelled' && priorEvent?.status !== 'cancelled' ? 'cancelled' : priorEvent ? 'corrected' : 'new';
        const [title, body] = describe(event, type);
        queue(`${kind}:${id}:${revision}:${type}`, event.updatedAt || session.updatedAt, title, body,
          { type: type === 'new' ? kind : `${kind}_${type}`, eventId: id, revision });
      }
      for (const [id, event] of Object.entries(previous)) {
        if (items[id]) continue;
        const [title, body] = describe(event, 'deleted');
        queue(`${kind}:${id}:${event.revision}:deleted`, session.updatedAt, title, body,
          { type: `${kind}_deleted`, eventId: id });
      }
    }

    for (const notice of notices.sort((a, b) => a.at - b.at)) {
      if (notice.at < now - 2 * 60 * 60 * 1000) continue;
      await deliver(`${sessionId}:${notice.key}`, liveTopic, notice.title, notice.body,
        { matchId: session.matchId, ...notice.data });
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

async function notifySeasonChanges(previous, current, deliver) {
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
  for (const item of results.slice(0, 5)) {
    await deliver(`season:${item.title}:${item.body}`, 'carniceros_competition', item.title, item.body, item.data);
  }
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

async function readExternalJson(url) {
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (error) {
    console.warn(`External source unavailable (${new URL(url).hostname}): ${error.message}`);
    return null;
  }
}

async function checkExternalUpdates(state, initialized, deliver) {
  const [manifest, payload] = await Promise.all([
    readExternalJson(`${otaUrl}?t=${Date.now()}`),
    readExternalJson(ckanUrl),
  ]);
  const next = {
    appVersion: state.appVersion,
    nativeVersionCode: state.nativeVersionCode,
    officialModified: state.officialModified,
  };
  if (manifest) {
    if (manifest.version) {
      const oldCode = Number(state.nativeVersionCode || 0);
      const nextCode = Number(manifest.nativeVersionCode || 0);
      const isNew = initialized && state.appVersion && (compareVersions(manifest.version, state.appVersion) > 0 || nextCode > oldCode);
      if (isNew) {
        const apk = nextCode > oldCode;
        await deliver(`app:${manifest.version}:${nextCode}`, 'carniceros_app', apk ? 'Nueva actualización de Carniceros FC' : 'La app tiene una nueva versión',
          apk ? `Ya está disponible la versión ${manifest.nativeVersionName || manifest.version}. Abre la app para actualizar.` : `Ya está disponible la versión ${manifest.version}. Abre la app para actualizar.`,
          { type: 'app_update', version: manifest.version, nativeVersionCode: nextCode });
      }
      next.appVersion = manifest.version;
      next.nativeVersionCode = nextCode;
    }
  }
  if (payload) {
    const modified = String(payload?.result?.modified || '');
    if (modified) {
      if (initialized && state.officialModified && state.officialModified !== modified) {
        await deliver(`official:${modified}`, 'carniceros_competition', 'Novedades de la competición', 'El Ayuntamiento ha actualizado calendario, resultados o clasificación. Abre la app para sincronizar los datos.', { type: 'official_competition' });
      }
      next.officialModified = modified;
    }
  }
  return next;
}

async function main() {
  if (process.argv.includes('--validate-fcm')) {
    await send('carniceros_diagnostic', 'Comprobación de Carniceros FC', 'Validación de acceso a FCM', {}, { validateOnly: true });
    console.log('FCM accepted the validation request. No notification was delivered.');
    return;
  }

  let state = {};
  try {
    state = JSON.parse(await fs.readFile(stateFilePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const now = Date.now();
  const [recentSessions, seasonSnapshot] = await Promise.all([
    db.collection(liveCollection).where('updatedAt', '>=', now - 24 * 60 * 60 * 1000)
      .orderBy('updatedAt', 'desc').limit(100).get(),
    db.doc(seasonPath).get(),
  ]);
  const liveDocs = recentSessions.docs;
  const initialized = Boolean(state.workerInitialized);
  const currentLive = projectLive(liveDocs.map((item) => ({ ...item.data(), sessionId: item.id })));
  const season = JSON.parse(JSON.stringify(projectSeason(seasonSnapshot.data() || {})));
  const previousSeason = safeJSON(state.seasonSnapshot);

  const sent = Object.fromEntries(Object.entries(state.sent || {}).filter(([, time]) => time > now - 7 * 24 * 60 * 60 * 1000));
  let deliveredCount = 0;
  const deliver = async (key, topic, title, body, data) => {
    if (Object.hasOwn(sent, key)) return;
    await send(topic, title, body, data, { tag: key });
    sent[key] = Date.now();
    deliveredCount += 1;
  };
  let nextState = state;
  try {
    const sendLive = initialized && process.env.NOTIFY_LIVE_ON_GITHUB !== 'false';
    await notifyLiveChanges(state.live || {}, currentLive, sendLive, deliver, now);
    await notifySeasonChanges(previousSeason, season, (key, ...message) =>
      deliver(`${state.workerCheckedAt || 0}:${key}`, ...message));
    const external = await checkExternalUpdates(state, initialized, deliver);
    nextState = {
      ...external,
      workerInitialized: true,
      live: liveCheckpoint(currentLive),
      seasonSnapshot: JSON.stringify(season),
      workerCheckedAt: now,
    };
  } finally {
    await fs.writeFile(stateFilePath, JSON.stringify({ ...nextState, sent }));
  }

  console.log(`Notification poll completed: ${liveDocs.length} recent registrations; ${Object.keys(season.fixtures).length} league fixtures; ${deliveredCount} sent.`);
}

main().catch((error) => {
  console.error('Notification poll failed:', error);
  process.exitCode = 1;
});
