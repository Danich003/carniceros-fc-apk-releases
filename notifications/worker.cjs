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
const accents = {
  team: '#B7242A',
  positive: '#2E7D32',
  red: '#C62828',
  yellow: '#E0A100',
  injury: '#C43A55',
  correction: '#536471',
  clock: '#E87332',
  league: '#285BA8',
};

admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId });
const db = admin.firestore();

async function send(topic, title, body, data = {}, { validateOnly = false, tag } = {}) {
  const accentColor = data.accentColor || (topic === 'carniceros_competition' ? accents.league : accents.team);
  return admin.messaging().send({
    topic,
    notification: { title, body },
    data: Object.fromEntries(Object.entries({ ...data, accentColor }).map(([key, value]) => [key, String(value)])),
    android: {
      priority: 'high',
      notification: { channelId: 'carniceros_avisos', sound: 'default', color: accentColor, ...(tag ? { tag } : {}) },
    },
  }, validateOnly);
}

function safeJSON(value) {
  try { return value ? JSON.parse(value) : null; } catch { return null; }
}

function score(events) {
  const active = events.filter((event) => event.status === 'active');
  return `${active.filter((event) => event.side === 'for').length}–${active.filter((event) => event.side === 'against').length}`;
}

function details(...items) {
  return items.filter(Boolean).join(' · ');
}

function minuteLabel(event) {
  if (!event.minute) return '';
  return event.phase === 2 ? `${event.minute}′ (2.ª)` : `${event.minute}′`;
}

function eventMessage(event, events, rival, type) {
  const isFor = event.side === 'for';
  const title = {
    cancelled: '↩ Gol anulado',
    deleted: '↩ Gol eliminado',
    corrected: '✏️ Gol corregido',
    new: isFor ? '⚽ Gol' : `⚽ Gol ${rival === 'el rival' ? 'del rival' : 'de ' + rival}`,
  }[type];
  const subject = type === 'new' && !isFor ? '' : event.scorerName;
  const assist = event.assistName && ['new', 'corrected'].includes(type) ? `Asiste ${event.assistName}` : '';
  return [
    details(title, subject),
    details(minuteLabel(event), `Carniceros ${score(events)} ${rival}`, assist),
    type === 'new' ? (isFor ? accents.positive : accents.red) : accents.correction,
  ];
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
  const [icon, label, color] = {
    yellow_card: ['🟨', 'Amarilla', accents.yellow],
    red_card: ['🟥', 'Roja', accents.red],
    injury: ['🩹', 'Lesión', accents.injury],
  }[action.type] || ['', 'Acción', accents.correction];
  const prefix = { cancelled: '↩ Acción anulada', corrected: '✏️ Acción corregida', deleted: '↩ Acción eliminada' }[type];
  const actionTitle = [icon, label].filter(Boolean).join(' ');
  if (!prefix) return [details(actionTitle, action.playerName), details(minuteLabel(action), `vs. ${rival}`), color];
  return [prefix, details(actionTitle, action.playerName, minuteLabel(action)), accents.correction];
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
    const queue = (key, at, title, body, data) => notices.push({ key, at, title, body, data });

    for (const phase of [1, 2]) {
      const start = session.phaseStartedAt[phase];
      const end = session.phaseEndedAt[phase];
      if (start && !old.phaseStartedAt?.[phase]) {
        queue(`half:${phase}:start`, start, phase === 1 ? '▶️ Empieza el partido' : '▶️ Empieza la 2.ª parte',
          phase === 1 ? `vs. ${session.rival}` : `Carniceros ${score(goals)} ${session.rival}`,
          { type: 'half_started', phase, accentColor: accents.clock });
      }
      if (end && !old.phaseEndedAt?.[phase]) {
        queue(`half:${phase}:end`, end, phase === 1 ? '⏸️ Descanso' : '🏁 Final del partido',
          `Carniceros ${score(goals)} ${session.rival}`, { type: phase === 1 ? 'half_ended' : 'match_fulltime', phase, accentColor: accents.clock });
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
        const [title, body, accentColor] = describe(event, type);
        queue(`${kind}:${id}:${revision}:${type}`, event.updatedAt || session.updatedAt, title, body,
          { type: type === 'new' ? kind : `${kind}_${type}`, eventId: id, revision, accentColor });
      }
      for (const [id, event] of Object.entries(previous)) {
        if (items[id]) continue;
        const [title, body, accentColor] = describe(event, 'deleted');
        queue(`${kind}:${id}:${event.revision}:deleted`, session.updatedAt, title, body,
          { type: `${kind}_deleted`, eventId: id, accentColor });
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

function scheduleCopy(previous, current, matchLabel, isClubMatch) {
  const dateChanged = previous?.date !== current.date || previous?.time !== current.time;
  const fieldNumberChanged = isClubMatch && previous?.fieldNumber !== current.fieldNumber;
  const fieldChanged = isClubMatch
    ? ['location', 'fieldNumber', 'venueKey'].some((field) => previous?.[field] !== current[field])
    : previous?.field !== current.field;
  const kitChanged = isClubMatch && previous?.kit !== current.kit;
  const date = String(current.date || '').trim().replace(/^(\d{1,2}\/\d{1,2})\/\d{4}$/, '$1');
  const time = String(current.time || '').trim().replace(/^(\d{1,2}:\d{2}):\d{2}$/, '$1');
  const location = String((isClubMatch ? current.location : current.field) || '').trim().replace(/\s*·\s*EXT$/i, '');
  const fieldNumber = isClubMatch ? String(current.fieldNumber || '').trim() : '';
  const where = fieldChanged && (fieldNumberChanged && fieldNumber
    ? details(location.replace(/(?:^|\s*·\s*|\s+)(?:campo\s+\d+\w*|f7\s*:\s*\d+\w*)$/i, ''), fieldNumber)
    : location || fieldNumber);
  const when = dateChanged && [date, time].filter(Boolean).join(' a las ');
  const kit = kitChanged && current.kit && `Camiseta ${String(current.kit).trim().toLowerCase()}`;
  const changes = [when, where, kit].filter(Boolean);

  const previousStatus = String(previous?.estado || '').trim().toUpperCase();
  const status = String(current.estado || '').trim().toUpperCase();
  if (previousStatus !== status) {
    if (['A', 'APLAZADO'].includes(status)) return { title: '⏳ Partido aplazado', body: matchLabel };
    if (['S', 'SUSPENDIDO'].includes(status)) return { title: '⛔ Partido suspendido', body: matchLabel };
    if (['CANCELADO', 'ANULADO'].includes(status)) return { title: '⛔ Partido cancelado', body: matchLabel };
    if (['A', 'APLAZADO', 'S', 'SUSPENDIDO'].includes(previousStatus) && ['R', 'PROGRAMADO'].includes(status)) {
      return { title: '📅 Partido reprogramado', body: details(matchLabel, ...changes) };
    }
  }

  let title = '📅 Calendario actualizado';
  if (changes.length === 1) {
    if (when) title = '📅 Nuevo horario';
    if (where) title = '📍 Cambio de campo';
    if (kit) title = '👕 Cambio de equipación';
  }
  return { title, body: details(matchLabel, ...changes) };
}

function rosterCopy(previous, current) {
  const oldPlayers = new Map(previous.map((player) => [player.id, player]));
  const newPlayers = new Map(current.map((player) => [player.id, player]));
  const additions = current.filter((player) => !oldPlayers.has(player.id));
  const departures = previous.filter((player) => !newPlayers.has(player.id));
  const edits = current.filter((player) => oldPlayers.has(player.id) &&
    JSON.stringify(oldPlayers.get(player.id)) !== JSON.stringify(player));

  if (additions.length + departures.length + edits.length === 1) {
    if (additions[0]?.displayName) return `Alta · ${additions[0].displayName}`;
    if (departures[0]?.displayName) return `Baja · ${departures[0].displayName}`;
    if (edits[0]?.displayName) return `Ficha de ${edits[0].displayName}`;
  }
  return details(
    additions.length && `${additions.length} ${additions.length === 1 ? 'alta' : 'altas'}`,
    departures.length && `${departures.length} ${departures.length === 1 ? 'baja' : 'bajas'}`,
    edits.length && `${edits.length} ${edits.length === 1 ? 'ficha editada' : 'fichas editadas'}`,
  ) || 'Consulta la plantilla en Equipo.';
}

async function notifySeasonChanges(previous, current, deliver) {
  if (!previous) return;
  const results = [];
  for (const [id, match] of Object.entries(current.matches)) {
    const old = previous.matches?.[id];
    if (!old) continue;
    const scoreChanged = match.carnicerosScore != null && match.rivalScore != null
      && (old.carnicerosScore !== match.carnicerosScore || old.rivalScore !== match.rivalScore);
    if (scoreChanged) {
      const corrected = old.carnicerosScore != null;
      const scoreline = `${match.carnicerosScore}–${match.rivalScore}`;
      const accentColor = corrected ? accents.correction
        : match.carnicerosScore > match.rivalScore ? accents.positive
          : match.carnicerosScore < match.rivalScore ? accents.red : accents.league;
      results.push({
        title: corrected ? `✏️ Marcador corregido · ${scoreline}` : `🏁 Final · ${scoreline}`,
        body: `vs. ${match.rival}`,
        data: { type: corrected ? 'result_corrected' : 'result', matchId: id, accentColor },
      });
    }
    const scheduleChanged = ['date', 'time', 'estado', 'home', 'fieldNumber', 'location', 'venueKey', 'kit', 'rivalKit', 'observaciones']
      .some((field) => old[field] !== match[field]);
    if (scheduleChanged) results.push({
      ...scheduleCopy(old, match, `vs. ${match.rival}`, true),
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
        title: oldHasResult ? '✏️ Resultado corregido' : '🏁 Resultado de liga',
        body: `${fixture.homeTeam} ${fixture.homeScore}–${fixture.awayScore} ${fixture.awayTeam}`,
        data: {
          type: oldHasResult ? 'result_corrected' : 'league_result',
          jornada: fixture.jornada,
          fixtureId: id,
          accentColor: oldHasResult ? accents.correction : accents.league,
        },
      });
    }
    const scheduleChanged = ['date', 'time', 'field', 'estado'].some((field) => old[field] !== fixture[field]);
    if (scheduleChanged) results.push({
      ...scheduleCopy(old, fixture, `${fixture.homeTeam} – ${fixture.awayTeam}`, false),
      data: { type: 'fixture', jornada: fixture.jornada, fixtureId: id },
    });
  }

  if (previous.players?.length && JSON.stringify(previous.players) !== JSON.stringify(current.players)) {
    results.push({
      title: '👥 Cambios en la plantilla',
      body: rosterCopy(previous.players, current.players),
      data: { type: 'roster', accentColor: accents.team },
    });
  }
  if (previous.competitionInfo && JSON.stringify(previous.competitionInfo) !== JSON.stringify(current.competitionInfo)) {
    results.push({
      title: '📋 Ficha de la liga actualizada',
      body: details(current.competitionInfo?.district, current.competitionInfo?.groupCode && `Grupo ${current.competitionInfo.groupCode}`) || 'Liga municipal de Madrid',
      data: { type: 'competition_info' },
    });
  }
  const changedStat = Object.keys(current.stats).find((key) => {
    const old = previous.stats?.[key] || { goals: 0, assists: 0 };
    const item = current.stats[key];
    return (old.goals !== item.goals || old.assists !== item.assists) && (item.goals || item.assists);
  });
  if (changedStat) {
    const matchId = changedStat.slice(0, changedStat.lastIndexOf('_'));
    const rival = current.matches[matchId]?.rival;
    results.push({
      title: '✏️ Acta actualizada',
      body: details(rival && `vs. ${rival}`, 'Goles y asistencias'),
      data: { type: 'stat_corrected', accentColor: accents.correction },
    });
  }
  for (const item of results.slice(0, 5)) {
    const { type, matchId, fixtureId } = item.data;
    await deliver(`season:${type}:${matchId || fixtureId || ''}:${item.title}:${item.body}`, 'carniceros_competition', item.title, item.body, item.data);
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
        const version = apk ? manifest.nativeVersionName || manifest.version : manifest.version;
        await deliver(`app:${manifest.version}:${nextCode}`, 'carniceros_app', `⬆️ Versión ${version} disponible`,
          'Abre la app para actualizar.',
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
        await deliver(`official:${modified}`, 'carniceros_competition', '📊 Datos oficiales de la liga',
          'Consulta resultados, clasificación y calendario.', { type: 'official_competition' });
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
