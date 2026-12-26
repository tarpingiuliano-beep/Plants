import './styles.css';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Geolocation } from '@capacitor/geolocation';
import { defaultState, loadAsync, save, flushNow, setSaveErrorHandler } from './store.js';
import { buildBackup, backupFileName, parseBackup, summarize, replaceWith, mergeWith, needsBackupReminder, lastBackupText } from './backup.js';
import { refreshCare } from './migrate.js';
import { askCare, askExtra, askJson, askSpecies, testGeminiKey } from './ai.js';
import { monthStartOf, isHidden, applyFeedback, buildFeedbackPrompt, parseFeedback, GENERIC_GUIDES, guideKindOf, buildGuidePrompt, parseGuide, startGuide, advanceGuide, retryStep, cancelGuide } from './guia.js';
import { TEMPLATES, templateById, buildRevisionPrompt, applyRevision, buildPlanPrompt, parsePlan, stageTask, stageState, stageEnd, createProject, projectProgress, addLog } from './projects.js';
import { taskTime } from './novedad.js';
import { pendingItems, buildDailySummary, ensureTracks, summaryParts, TRACK_EVERY } from './hoy.js';
import { KINDS, applyGeneral, buildGeneralPrompt, parseGeneral } from './general.js';
import { MONTHS, eventsOf, eventsInMonth, digestText, buildMonthlyDigests, monthsText } from './extras.js';
import { CLOUD_FILE, validRepo, cloudDue, pushBackup, pullBackup } from './cloud.js';
import { withChatRule } from './chat.js';
import { waterRenewDays, WATER_TIPS, waterFit, cleaningTask, buildWaterPrompt, parseWater } from './agua.js';
import { DEFAULT_ZONES, LIGHT_OPTIONS, zoneOf, assess, placementFor, cleanZones, upgradeZones, LEVEL_ICON } from './casa.js';
import { shareTextFile, copyText, sharePhotosWithText } from './files.js';
import {
  MAX_PHOTOS, makeTask, buildPrompt, buildConvertPrompt, parseAnswer, tasksFromActions, endInfiniteTasks, archiveStale, STALE_DAYS, completeTask, removeTask, shiftFollowing, nextSaturday, postponeTasks, taskState, taskText, dueTasks, buildTaskSchedule,
} from './novedad.js';
import {
  dateStr,
  addDays,
  daysBetween,
  nextDue,
  waterStatus,
  statusText,
  sortPlants,
  newPlant,
  waterPlant,
  addNote,
  adjustedDays,
  buildColdAlerts,
  calibrate,
  tagLastWatering,
  SOIL,
  buildHeatAlerts,
  buildStormAlerts,
  stormOf,
  plantsAtHeatRisk,
  projectDue,
  plantsAtColdRisk,
  COLD_ALERT_FROM,
} from './logic.js';
import { PLACEMENTS, placementOf, lookup, searchSpecies, allNames, advice, lightLabel } from './species.js';
import { fetchClimate, searchCity, identifyPlant, fetchWiki, testKey } from './net.js';
import {
  isNative,
  permissionState,
  askPermission,
  setupChannel,
  reschedule,
  onNotificationTap,
  sendTest,
  exactAlarmState,
  openExactAlarmSettings,
} from './notifications.js';

let data = defaultState();
let perm = 'unsupported';
let exactAlarm = 'unsupported';
let draft = null; // borrador del formulario de planta
let cityResults = [];
let cityMsg = '';
let keyMsg = '';
let cloudMsg = '';
let cloudBusy = false;
let gMsg = '';
let aiBusy = false;

const $app = document.getElementById('app');
const $toast = document.getElementById('toast');

/* ---------- utilidades ---------- */

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (ymd) => {
  const [y, m, d] = String(ymd).split('-').map(Number);
  return `${d}/${m}/${y}`;
};
const fmtDay = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
};
const fmtWhen = (iso) =>
  new Date(iso).toLocaleString('es-AR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const ago = (ms) => {
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (m < 2) return 'recién';
  if (m < 90) return `hace ${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `hace ${h} h` : `hace ${Math.round(h / 24)} días`;
};
const online = () => navigator.onLine !== false;

let toastTimer;
function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2600);
}

let nov = null; // "Sumar novedad" en curso
const newNov = (plantId) => ({ mode: 'normal', pasted: '', busy: false, plantId, text: '', photos: [], step: 'form', raw: '', result: null, msg: '' });
let pendingRestore = null; // { backup, summary } esperando confirmación
let backupMsg = '';

const route = () => location.hash.replace(/^#/, '') || '/';
const routeName = () => route().split('/')[1] || '';
const go = (path, replace = false) => {
  if (replace) location.replace(`#${path}`);
  else location.hash = path;
};

const getPlant = (id) => data.plants.find((p) => p.id === id);
const getProject = (id) => data.projects.find((p) => p.id === id);
const gTime = () => `${pad(data.settings.hour)}:${pad(data.settings.minute)}`;
const hiddenFn = (p, ev, m) => isHidden(p, ev.kind, monthStartOf(m));
const holders = () => [...data.plants, ...data.projects.filter((j) => !j.done)];
// Solo la temporada de reproducción (esquejes, semillas, división…): abono, poda y trasplante ya no se muestran ni avisan
const seasonOf = (p) => {
  const ex = p.sci ? data.species[p.sci]?.extra : null;
  return ex ? { ...ex, abono: null, poda: null, trasplante: null } : null;
};
const careOf = (p) => (p.sci ? data.species[p.sci]?.care || lookup(p.sci, p.genus, p.family) : null);

/** Avisos de helada/frío para las notificaciones */
const extraAlerts = () => [
  ...buildColdAlerts(data.plants, data.climate, careOf, placementOf),
  ...buildHeatAlerts(data.plants, data.climate, careOf, placementOf),
  ...buildStormAlerts(data.plants, data.climate, placementOf),
  ...(data.settings.notifMode === 'separados'
    ? buildTaskSchedule(holders(), new Date(), gTime())
    : buildDailySummary(data.plants, data.projects, data.settings)),
];

function persist({ resched = true } = {}) {
  applyClimate();
  data.plants = ensureTracks(data.plants, dateStr());
  if (!save(data)) toast('⚠️ No hay espacio para guardar. Probá con fotos más chicas.');
  if (resched) reschedule(data.plants, data.settings, extraAlerts());
}

/** Achica una foto (data URL) para no llenar el almacenamiento */
function shrink(dataUrl, max = 720) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * k);
        c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.78));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    setTimeout(() => resolve(dataUrl), 4000); // por si el WebView no dispara ningún evento
    img.src = dataUrl;
  });
}

function fileToDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('No se pudo leer la foto'));
    r.readAsDataURL(file);
  });
}

/* ---------- clima, base de especies y sincronización ---------- */

/** Recalcula la frecuencia de las plantas en modo automático */
function applyClimate() {
  const t = data.climate?.avgTemp;
  data.plants = data.plants.map((p) => {
    if (!(p.auto && p.baseDays)) return p;
    const pl = placementOf(p.placement);
    const eff = { ...p, baseDays: p.baseDays * (p.calib || 1) }; // lo aprendido de esta planta
    return {
      ...p,
      everyDays: adjustedDays(eff.baseDays, pl, t),
      projDue: projectDue(eff, pl, data.climate),
      projFor: p.lastWatered,
    };
  });
}

async function refreshClimate(force = false) {
  if (!data.place || !online()) return;
  const c = data.climate;
  if (!force && c && Date.now() - c.fetchedAt < 3 * 3600 * 1000) return;
  try {
    data.climate = await fetchClimate(data.place);
    applyClimate();
    persist();
    if (['', 'p'].includes(routeName())) render();
  } catch (e) {
    console.warn(e);
  }
}

/** Completa con wifi la info de las especies que se fueron sumando */
async function syncSpecies() {
  if (!online()) return;
  let changed = false;
  for (const sp of Object.values(data.species)) {
    const recently = sp.wikiTried && Date.now() - sp.wikiTried < 7 * 86400000;
    if (sp.wiki || recently) continue;
    sp.wikiTried = Date.now();
    const w = await fetchWiki(sp.sci);
    if (w) sp.wiki = w.text;
    changed = true;
  }
  if (changed) {
    persist({ resched: false });
    if (['p', 'ajustes'].includes(routeName())) render();
  }
}

/** Pide a Gemini (una vez por especie) los cuidados base y la ficha de temporada. */
async function syncAiCare() {
  const key = data.keys.gemini;
  if (!key || !online() || aiBusy) return;
  aiBusy = true;
  try {
    if (!data.keys.geminiModel) {
      const t = await testGeminiKey(key);
      if (!t.ok) return;
      data.keys.geminiModel = t.model;
    }
    let changed = false;
    const recent = (t) => t && Date.now() - t < 6 * 3600000;
    outer: for (const sp of Object.values(data.species)) {
      const plant = data.plants.find((p) => p.sci === sp.sci);
      if (!['especie', 'IA'].includes(sp.care?.source) && !recent(sp.aiTried)) {
        sp.aiTried = Date.now();
        changed = true;
        const r = await askCare(
          { sci: sp.sci, commonName: sp.names?.[0], family: plant?.family, placement: placementOf(plant?.placement), place: data.place, climate: data.climate },
          key,
          data.keys.geminiModel,
        );
        if (r.care) {
          sp.care = r.care;
          data.plants = data.plants.map((p) => (p.sci === sp.sci && p.auto ? { ...p, baseDays: r.care.days } : p));
        } else {
          if (/ 404/.test(r.error || '')) data.keys.geminiModel = '';
          if (r.quota) break outer;
        }
      }
      if ((!sp.extra || sp.extraStale) && !recent(sp.extraTried)) {
        sp.extraTried = Date.now();
        changed = true;
        const r = await askExtra({ sci: sp.sci, commonName: sp.names?.[0], place: data.place, myFertilizer: data.settings.myFertilizer }, key, data.keys.geminiModel);
        if (r.extra) {
          sp.extra = r.extra;
          sp.extraStale = false;
        } else {
          if (/ 404/.test(r.error || '')) data.keys.geminiModel = '';
          if (r.quota) break outer;
        }
      }
    }
    if (changed) {
      applyClimate();
      persist();
      if (['p', 'ajustes', '', 'calendario'].includes(routeName())) render();
    }
  } finally {
    aiBusy = false;
  }
}

async function syncOnline() {
  await refreshClimate();
  await syncSpecies();
  await syncAiCare();
}

/** Si la tabla ahora conoce una especie que se guardó con datos de la familia, usa los datos propios de la especie. */
function upgradeSpeciesFromTable() {
  let changed = false;
  for (const [sci, sp] of Object.entries(data.species || {})) {
    if (!sp?.care || !['familia', 'género', 'genérico'].includes(sp.care.source)) continue;
    const pl = data.plants.find((x) => x.sci === sci);
    const fresh = lookup(sci, pl?.genus || '', pl?.family || '');
    if (fresh.source === 'especie') {
      data.species[sci] = { ...sp, names: sp.names?.length ? sp.names : fresh.names, care: fresh };
      changed = true;
    }
  }
  return changed;
}

function rememberSpecies(sci, genus, family) {
  if (!sci || data.species[sci]) return;
  const care = lookup(sci, genus, family);
  data.species[sci] = { sci, names: care.names, care, wiki: '', addedAt: Date.now() };
}

/* ---------- borrador del formulario ---------- */

function newDraft(p) {
  if (!p) {
    return {
      id: '', photo: '', full: '', sci: '', genus: '', family: '', speciesText: '', name: '', nameTouched: false,
      placement: 'interior-luz', auto: true, everyDays: 7, lastWatered: dateStr(), medium: 'tierra', zone: '',
      candidates: [], status: 'idle', msg: '', aiCare: null, aiInfo: null, aiBusy: false, aiMsg: '',
    };
  }
  return {
    id: p.id, photo: p.photo, full: '', sci: p.sci || '', genus: p.genus || '', family: p.family || '',
    speciesText: p.sci || p.species || '', name: p.name, nameTouched: true,
    placement: p.placement || 'interior-luz', auto: !!p.auto, everyDays: p.everyDays, lastWatered: p.lastWatered,
    medium: p.water ? 'agua' : 'tierra', zone: p.zone || '',
    candidates: [], status: 'idle', msg: '', aiCare: null, aiInfo: null, aiBusy: false, aiMsg: '',
  };
}

function syncDraft() {
  if (!draft) return;
  const v = (id) => document.getElementById(id);
  if (v('f-name')) {
    if (v('f-name').value !== draft.name) draft.nameTouched = true;
    draft.name = v('f-name').value;
  }
  if (v('f-species')) draft.speciesText = v('f-species').value;
  if (v('f-every')) draft.everyDays = v('f-every').value;
  if (v('f-last')) draft.lastWatered = v('f-last').value;
  if (v('f-auto')) draft.auto = v('f-auto').checked;
}

const draftCare = () => (draft?.sci ? (draft.aiCare && draft.aiCare.sci === draft.sci ? draft.aiCare : lookup(draft.sci, draft.genus, draft.family)) : null);

function pickCandidate(i) {
  const c = draft.candidates[i];
  if (!c) return;
  draft.sci = c.sci;
  draft.genus = c.genus;
  draft.family = c.family;
  draft.speciesText = c.sci;
  if (!draft.nameTouched || !draft.name) {
    draft.name = c.common || c.sci;
    draft.nameTouched = false;
  }
}

function resolveManualSpecies() {
  const text = draft.speciesText.trim();
  if (!text) {
    draft.sci = '';
    draft.genus = '';
    draft.family = '';
    return;
  }
  const hit = searchSpecies(text)[0];
  if (hit) {
    draft.sci = hit.sci.charAt(0).toUpperCase() + hit.sci.slice(1);
    draft.genus = '';
    draft.family = '';
    if (!draft.nameTouched || !draft.name) {
      draft.name = hit.names[0] || draft.sci;
      draft.nameTouched = false;
    }
  } else {
    draft.sci = text.charAt(0).toUpperCase() + text.slice(1);
    draft.genus = '';
    draft.family = '';
    if (!draft.nameTouched || !draft.name) {
      draft.name = draft.sci;
      draft.nameTouched = false;
    }
  }
}

async function takePhoto() {
  syncDraft();
  let full = '';
  if (isNative()) {
    try {
      const ph = await Camera.getPhoto({
        quality: 80,
        width: 1024,
        resultType: CameraResultType.DataUrl,
        source: CameraSource.Prompt,
        promptLabelHeader: 'Foto de la planta',
        promptLabelPhoto: 'Elegir de la galería',
        promptLabelPicture: 'Sacar foto',
        promptLabelCancel: 'Cancelar',
      });
      full = ph.dataUrl || '';
    } catch {
      return; // canceló
    }
  } else {
    document.getElementById('photo-input')?.click();
    return;
  }
  await onPhoto(full);
}

async function onPhoto(full) {
  if (!full) return;
  draft.full = full;
  draft.photo = await shrink(full, 720);
  draft.candidates = [];
  draft.msg = '';
  await identify();
}

async function identify() {
  if (!draft?.full) return;
  if (!data.keys.plantnet) {
    draft.status = 'nokey';
    return render();
  }
  if (!online()) {
    draft.status = 'offline';
    return render();
  }
  draft.status = 'identifying';
  render();
  try {
    draft.candidates = await identifyPlant(draft.full, data.keys.plantnet);
    if (draft.candidates.length) {
      draft.status = 'done';
      pickCandidate(0);
    } else {
      draft.status = 'nomatch';
    }
  } catch (e) {
    draft.status = 'error';
    draft.msg = e.message;
  }
  render();
}

/* ---------- vistas ---------- */

const photoHtml = (p, cls) =>
  p.photo ? `<img class="${cls}" src="${p.photo}" alt="" />` : `<div class="${cls}">🪴</div>`;

function weatherLine() {
  const c = data.climate;
  if (!data.place) return '';
  if (!c) return `📍 ${esc(data.place.name)}`;
  return `📍 ${esc(data.place.name)} · ${Math.round(c.avgTemp)} °C de media esta semana`;
}

const cloudOn = () => !!(data.keys.github && validRepo(data.keys.githubRepo));

/** Sube el respaldo a GitHub. manual=true muestra el resultado; el automático solo guarda el estado. */
async function cloudBackup(manual) {
  if (cloudBusy || !cloudOn() || !online()) return;
  cloudBusy = true;
  const r = await pushBackup({ token: data.keys.github, repo: data.keys.githubRepo, text: JSON.stringify(buildBackup(data)) });
  cloudBusy = false;
  const now = new Date().toISOString();
  if (r.ok) {
    data.lastCloudBackup = now;
    data.lastBackup = now;
    data.cloudError = '';
  } else {
    data.cloudError = r.error;
  }
  persist({ resched: false });
  if (manual) cloudMsg = r.ok ? '✅ Respaldo subido a GitHub.' : r.error;
  if (routeName() === 'ajustes') render();
}

function maybeAutoBackup() {
  if (online() && cloudDue(data.keys, data.lastCloudBackup, new Date(), data.keys.githubAuto !== false)) cloudBackup(false);
}

/** Todo lo pendiente en un solo pantallazo: lo atrasado y lo de hoy (riegos, tareas y mediciones). */
function hoyPanelHtml(today) {
  if (!data.plants.length && !data.projects.length) return '';
  const r = pendingItems(data.plants, data.projects, today);
  if (!r.all.length) return '<div class="card hoy ok"><b>✅ Hoy no hay nada para hacer</b><div class="sub">Respetá el plan: si no toca, no hace falta regar.</div></div>';
  const isProj = (h) => !!getProject(h.id);
  const late = (i) => (i.late > 0 ? `<span class="late-tag">${i.late === 1 ? 'ayer' : `${i.late} d`}</span>` : '');
  const nameOf = (h) => `<a href="#/${isProj(h) ? 'proyecto' : 'p'}/${h.id}">${isProj(h) ? `${esc(h.icon || '🌱')} ` : ''}${esc(h.name)}</a>`;
  const row = (i) => {
    const h = i.holder;
    if (i.kind === 'water') {
      return `<div class="hoy-row"><div class="hoy-txt">${nameOf(h)}${late(i)}</div><button class="btn secondary" data-action="water" data-id="${h.id}" aria-label="Ya ${h.water ? 'renové el agua' : 'regué'}">✓</button></div>`;
    }
    if (i.kind === 'measure') {
      return `<div class="hoy-row"><div class="hoy-txt">${nameOf(h)}</div><button class="btn secondary" data-action="grow-open" data-id="${h.id}">Medir</button></div>`;
    }
    return `<div class="hoy-row"><div class="hoy-txt">${nameOf(h)}<span class="what">· ${esc(i.task.title)}</span>${late(i)}</div><button class="btn secondary" data-action="task-done" data-id="${h.id}" data-tid="${i.task.id}" aria-label="Hecha">✓</button></div>`;
  };
  const sec = (title, items) => (items.length ? `<div class="hoy-grp"><div class="hoy-sec">${title}</div>${items.map(row).join('')}</div>` : '');
  const waters = r.all.filter((i) => i.kind === 'water');
  const allTasks = r.all.filter((i) => i.kind === 'task').sort((a, b) => (a.late || 0) - (b.late || 0));
  const tasks = tasksOpen ? allTasks : allTasks.slice(0, 5);
  const hiddenTasks = allTasks.length - tasks.length;
  const meas = r.all.filter((i) => i.kind === 'measure');
  const lateTasks = allTasks.filter((i) => i.late > 0).length;
  return `<div class="card hoy">
      <div class="hoy-head"><b>📋 Para hoy</b><span class="sub">${esc([...summaryParts(r.all), r.late.length ? `${r.late.length} atrasadas` : ''].filter(Boolean).join(' · '))}</span></div>
      ${sec('💧 Regar', waters)}${sec('⏰ Tareas', tasks)}${hiddenTasks > 0 ? `<button class="btn secondary block" data-action="tasks-more">Ver ${hiddenTasks} más</button>` : tasksOpen && allTasks.length > 5 ? '<button class="btn secondary block" data-action="tasks-more">Ver menos</button>' : ''}${sec('📏 Medir', meas)}
      ${allTasks.length ? `<div class="row hoy-foot"><button class="btn secondary" data-action="tareas">Ver con detalles</button>
        ${lateTasks ? `<button class="btn secondary" data-action="tasks-clean">🧹 Limpiar ${lateTasks === 1 ? 'la vencida' : `las ${lateTasks} vencidas`}</button>` : ''}
        <button class="btn secondary" data-action="tasks-saturday">Todas al sábado ${esc(fmtDay(nextSaturday(today)))}</button></div>` : ''}
    </div>`;
}

const isOutPlant = (p) => {
  if (p.water) return false;
  const z = zoneOf(data.zones, p.zone);
  return z ? !!z.outdoor && !z.covered : !!placementOf(p.placement).outdoor;
};
const isCoveredPlant = (p) => !p.water && !!zoneOf(data.zones, p.zone)?.covered;
let tasksOpen = false;
let plantsOpen = null; // null = automático (abierta si no hay nada pendiente)

function viewList() {
  const today = dateStr();
  const plants = sortPlants(data.plants, today);
  const banners = [];
  const setup = []; // avisos de configuración: van plegados, no ensucian el cuaderno

  if (isNative() && perm !== 'granted') {
    setup.push(`<div class="banner"><span>🔔 Activá las notificaciones para que te avise cuándo regar.</span>
      <button class="btn" data-action="ask-perm">Activar</button></div>`);
  }
  if (!cloudOn() && needsBackupReminder(data.plants.length, data.lastBackup)) {
    setup.push(`<div class="banner"><span>💾 ${data.lastBackup ? 'Hace rato que no hacés un respaldo.' : 'Todavía no hiciste un respaldo de tus plantas.'}</span>
      <button class="btn" data-action="settings">Respaldar</button></div>`);
  }
  if (data.undoMove) {
    const n = Object.keys(data.undoMove.prev).length;
    banners.unshift(`<div class="banner"><span>↩️ Pasaste ${n === 1 ? '1 tarea' : `${n} tareas`} al sábado ${esc(fmtDay(data.undoMove.target))}. ¿Fue sin querer?</span>
      <button class="btn" data-action="undo-saturday">Deshacer</button>
      <button class="btn secondary" data-action="undo-dismiss">Está bien</button></div>`);
  }
  if (data.undoRain) {
    const n = Object.keys(data.undoRain.prev).length;
    banners.unshift(`<div class="banner rain"><span>🌧️ Marcaste lluvia: ${n === 1 ? '1 planta' : `${n} plantas`} de afuera ${n === 1 ? 'quedó' : 'quedaron'} como regadas hoy. ¿Fue sin querer?</span>
      <button class="btn" data-action="undo-rain">Deshacer</button>
      <button class="btn secondary" data-action="rain-dismiss">Está bien</button></div>`);
  }
  const noZone = (data.zones || []).length ? data.plants.filter((p) => !p.zone).length : 0;
  if (noZone) {
    setup.push(`<div class="banner"><span>📍 ${noZone === 1 ? '1 planta sin lugar definido' : `${noZone} plantas sin lugar definido`} en tu casa. Completalo y te digo si está bien ubicada.</span>
      <button class="btn" data-action="lugares">Completar</button></div>`);
  }
  if (!data.place) {
    setup.push(`<div class="banner"><span>📍 Elegí dónde vivís y ajusto el riego al clima de tu zona.</span>
      <button class="btn" data-action="settings">Elegir</button></div>`);
  }
  const c = data.climate;
  if (c) {
    const days = c.days.slice(0, 3).filter((d) => d.min <= COLD_ALERT_FROM);
    const worst = days.reduce((m, d) => (!m || d.min < m.min ? d : m), null);
    if (worst) {
      const risk = plantsAtColdRisk(data.plants, worst.min, careOf, placementOf);
      if (risk.length) {
        banners.push(`<div class="banner cold"><span>${worst.min <= 0 ? '❄️ Helada' : '🥶 Frío'} el ${fmtDay(worst.date)}
          (mínima ${Math.round(worst.min)} °C). Entrá o cubrí: <b>${risk.map((p) => esc(p.name)).join(', ')}</b></span></div>`);
      }
    }
    const hot = c.days.slice(0, 2).find((d) => plantsAtHeatRisk(data.plants, d.max, careOf, placementOf).length);
    if (hot) {
      const risk = plantsAtHeatRisk(data.plants, hot.max, careOf, placementOf);
      banners.push(`<div class="banner cold"><span>🥵 Calor fuerte el ${fmtDay(hot.date)} (máxima ${Math.round(hot.max)} °C).
        Revisá la humedad y dales sombra: <b>${risk.map((p) => esc(p.name)).join(', ')}</b></span></div>`);
    }
    const stormDay = c.days.slice(0, 2).find((d) => stormOf(d));
    const outside = data.plants.filter((p) => placementOf(p.placement).outdoor);
    if (stormDay && outside.length) {
      const what = { granizo: 'tormenta con posible granizo', tormenta: 'tormenta', viento: 'viento fuerte' }[stormOf(stormDay)];
      banners.push(`<div class="banner cold"><span>⛈️ ${fmtDay(stormDay.date)}: ${what}. Entrá o resguardá:
        <b>${outside.map((p) => esc(p.name)).join(', ')}</b></span></div>`);
    }
    if (c.rainToday >= 5) {
      const wet = plants.filter((p) => !p.water && placementOf(p.placement).outdoor && waterStatus(p, today).days <= 0);
      if (wet.length) {
        banners.push(`<div class="banner rain"><span>🌧️ Hoy llueve (${Math.round(c.rainToday)} mm): no hace falta regar
          <b>${wet.map((p) => esc(p.name)).join(', ')}</b>.</span><button class="btn" data-action="rain">Contar como riego</button></div>`);
      }
    }
  }

  const cards = plants
    .map((p) => {
      const st = waterStatus(p, today);
      const zn = zoneOf(data.zones, p.zone);
      const meta = [p.species || p.sci, p.water ? '💧 en agua' : '', zn ? zn.name : placementOf(p.placement).label].filter(Boolean).join(' · ');
      const as = zn ? assess(p, careOf(p), data.zones, data.climate) : null;
      return `<div class="card plant-card" data-action="open" data-id="${p.id}">
        ${photoHtml(p, 'thumb')}
        <div class="info">
          <div class="name">${esc(p.name)}</div>
          <div class="sub">${esc(meta)}</div>
          <span class="chip ${st.state}">${statusText(st, p.water)}</span>${as && as.move ? ' <span class="chip soon">📍 Conviene moverla</span>' : ''}
        </div>
        <button class="water-btn" data-action="water" data-id="${p.id}" aria-label="${p.water ? 'Renové el agua de' : 'Regar'} ${esc(p.name)}">${p.water ? '🔄' : '💧'}</button>
      </div>`;
    })
    .join('');

  const nPending = pendingItems(data.plants, data.projects, today).all.length;
  const open = plantsOpen === null ? nPending === 0 : plantsOpen;
  const hasOut = data.plants.some(isOutPlant);
  const empty = `<div class="empty"><div class="big">📷</div>
    <p><b>Sacale una foto a tu primera planta.</b></p>
    <p>La reconozco y te digo cómo cuidarla.</p></div>`;

  return `<div class="topbar"><h1>Cuaderno de hoy</h1>
      <div class="row" style="flex: none; gap: 4px"><button class="icon-btn" data-action="gn-open" aria-label="Novedad general">📝</button><button class="icon-btn" data-action="calendar" aria-label="Calendario">📅</button>
      <button class="icon-btn" data-action="settings" aria-label="Ajustes">⚙️</button></div></div>
    ${data.place ? `<p class="sub" style="margin: -6px 0 12px">${weatherLine()}</p>` : ''}
    ${banners.join('')}
    ${hoyPanelHtml(today)}
    ${hasOut ? '<button class="btn secondary block" style="margin: 0 0 12px" data-action="rain">🌧️ Llovió</button>' : ''}
    ${setup.length ? `<details class="card setup"><summary><b>⚙️ Para configurar (${setup.length})</b></summary>${setup.join('')}</details>` : ''}
    ${plants.length ? `<button class="fold-head" data-action="fold-plants" aria-expanded="${open}">🌿 Mis plantas (${plants.length}) <span>${open ? '▴' : '▾'}</span></button>${open ? cards : ''}` : empty}
    ${projectsListHtml()}
    <button class="fab" data-action="new" aria-label="Agregar planta">+</button>`;
}

function careCardHtml(care, placement, extra = {}) {
  if (!care) return '';
  const lines = advice(care, placement);
  const t = data.climate?.avgTemp;
  const days = adjustedDays(care.days, placement, t);
  const srcText = {
    especie: 'datos de la especie',
    género: 'datos del género (aproximado)',
    familia: 'datos de la familia (aproximado)',
    genérico: 'estimación general',
    IA: `consultado a Gemini (seguridad ${care.confidence || 'media'})`,
  }[care.source];
  return `<div class="card care">
      <div class="care-head">
        <b>Cuidados recomendados</b>
        <span class="sub">${esc(srcText)}</span>
      </div>
      <div class="care-grid">
        <div>💧 <b>Cada ${days} ${days === 1 ? 'día' : 'días'}</b><span class="sub">${
          Number.isFinite(t) ? `ajustado a ${Math.round(t)} °C y a su lugar` : 'sin datos de clima todavía'
        }</span></div>
        <div>💡 <b>${esc(lightLabel(care.light))}</b></div>
        <div>🌡️ <b>Aguanta hasta ${care.minTemp} °C</b></div>
        <div>💨 <b>Humedad ${esc(care.humidity)}</b></div>
      </div>
      ${lines.length ? `<ul class="notes">${lines.map((l) => `<li>⚠️ ${esc(l)}</li>`).join('')}</ul>` : ''}
      ${care.tips.length ? `<ul class="notes">${care.tips.map((l) => `<li>🌱 ${esc(l)}</li>`).join('')}</ul>` : ''}
      ${extra.wiki ? `<p class="wiki">${esc(extra.wiki)}</p>` : ''}
    </div>`;
}

let waterBusy = '';
let waterMsg = '';

function waterCardHtml(p) {
  const fit = waterFit(p);
  const t = data.climate?.avgTemp;
  const sug = waterRenewDays(t);
  const wc = p.waterCare;
  const gem = wc
    ? `<div style="margin-top: 10px"><b>🤖 Gemini sobre esta especie en agua</b> <span class="sub">· ${esc(wc.apta)} · seguridad ${esc(wc.confianza)}</span>
        ${wc.dias && wc.dias !== p.everyDays ? `<p class="sub" style="margin: 6px 0">Sugiere renovar el agua cada ${wc.dias} días. <button class="btn secondary" data-action="water-days" data-id="${p.id}" data-d="${wc.dias}">Usar ${wc.dias}</button></p>` : ''}
        ${wc.consejos.length ? `<ul class="notes">${wc.consejos.map((x) => `<li>🌱 ${esc(x)}</li>`).join('')}</ul>` : ''}
        ${wc.riesgos.length ? `<ul class="notes">${wc.riesgos.map((x) => `<li>⚠️ ${esc(x)}</li>`).join('')}</ul>` : ''}
        ${wc.nutrientes ? `<p class="sub">Nutrientes: ${esc(wc.nutrientes)}</p>` : ''}
        ${wc.pasoATierra ? `<p class="sub">Pasar a tierra: ${esc(wc.pasoATierra)}</p>` : ''}</div>`
    : '';
  return `<div class="card" style="padding: 16px; margin-top: 12px"><b>💧 Cultivo en agua</b>
      <p class="sub" style="margin: 6px 0">${esc(fit.text)}</p>
      ${Number.isFinite(t) && sug !== p.everyDays ? `<p class="sub" style="margin: 6px 0">Con ${Math.round(t)} °C de media conviene renovar cada ~${sug} días (ahora: cada ${p.everyDays}). <button class="btn secondary" data-action="water-days" data-id="${p.id}" data-d="${sug}">Usar ${sug}</button></p>` : ''}
      <ul class="notes">${WATER_TIPS.map((x) => `<li>💧 ${esc(x)}</li>`).join('')}</ul>
      ${gem}
      ${hasGemini() ? `<button class="btn secondary block" style="margin-top: 10px" data-action="ask-water" data-id="${p.id}" ${waterBusy === p.id ? 'disabled' : ''}>${waterBusy === p.id ? 'Consultando…' : `🤖 ${wc ? 'Actualizar' : 'Pedir'} recomendaciones a Gemini`}</button>` : '<p class="hint">Con tu clave de Gemini (en Ajustes) te doy recomendaciones específicas de esta especie en agua.</p>'}
      ${waterMsg ? `<p class="status warn" style="margin-top: 8px">${esc(waterMsg)}</p>` : ''}
    </div>`;
}

const zoneOptions = (sel) =>
  `<option value="">— Sin definir —</option>${(data.zones || []).map((z) => `<option value="${esc(z.id)}" ${sel === z.id ? 'selected' : ''}>${esc(z.name)}</option>`).join('')}`;

const LEVEL_TEXT = { bien: 'Está bien ubicada.', ojo: 'Se las arregla, pero no es lo ideal.', mal: 'Ahí no le conviene.', 'sin-datos': '' };

/** Evaluación de una planta: dónde está, si le queda bien y a dónde moverla. */
function zoneAssessHtml(p) {
  const a = assess(p, careOf(p), data.zones, data.climate);
  const mv = a.move ? `<p style="margin: 8px 0 0">➡️ <b>Te recomiendo moverla a: ${esc(a.move.zone.name)}</b><br /><span class="sub">${esc(a.move.zone.sun)}. ${esc(a.move.zone.note)}</span></p>` : '';
  if (a.state === 'sin-lugar') {
    return `<p class="sub" style="margin: 8px 0 0">Elegí en qué lugar está y te digo si le queda bien.</p>${a.move ? `<p class="sub" style="margin: 6px 0 0">Por lo que pide la especie, le iría bien: <b>${esc(a.move.zone.name)}</b>.</p>` : ''}`;
  }
  return `<p style="margin: 8px 0 0">${LEVEL_ICON[a.state]} <b>${LEVEL_TEXT[a.state]}</b></p>
    ${a.fit.reasons.length ? `<ul class="notes">${a.fit.reasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}${mv}`;
}

function zoneCardHtml(p) {
  if (!(data.zones || []).length) return '';
  const z = zoneOf(data.zones, p.zone);
  return `<div class="card" style="padding: 16px; margin-top: 12px"><b>📍 Lugar en mi casa</b>${z ? ` <span class="sub">· ${esc(z.sun)}</span>` : ''}
      <select data-zone-sel="${p.id}" style="margin-top: 8px">${zoneOptions(p.zone)}</select>
      ${zoneAssessHtml(p)}
      <p class="hint" style="margin: 8px 0 0">Sale de la luz y temperatura que pide la especie y de las horas de sol que estimé para cada lugar (editables en Ajustes → Lugares de mi casa). Si ves hojas quemadas o estiradas, es la planta quien tiene la última palabra.</p></div>`;
}

function viewDetail(p) {
  const today = dateStr();
  const st = waterStatus(p, today);
  const care = careOf(p);
  const sp = data.species[p.sci];
  const histItem = (h) => {
    if (h.type === 'novedad') {
      const d = h.diagnosis || {};
      return `<li><span>🩺</span><div><div>${esc(h.note || 'Novedad')}</div>
        ${d.causa ? `<div class="sub">Causa probable: ${esc(d.causa)}${d.confianza ? ` (confianza ${esc(d.confianza)})` : ''}</div>` : ''}
        ${(h.photos || []).length ? `<div class="thumbs">${h.photos.map((x) => `<img src="${x}" alt="" />`).join('')}</div>` : ''}
        <div class="when">${fmtWhen(h.at)}</div></div></li>`;
    }
    return `<li><span>${h.type === 'riego' ? (p.water ? '🔄' : '💧') : '📝'}</span>
      <div><div>${h.type === 'riego' ? `${p.water ? 'Cambio de agua' : 'Riego'}${h.soil ? ` — ${esc(SOIL[h.soil] || '')}` : ''}` : esc(h.note)}${h.type === 'riego' && h.note ? ` — ${esc(h.note)}` : ''}</div>
      <div class="when">${fmtWhen(h.at)}</div></div></li>`;
  };
  const hist = p.history.length ? p.history.map(histItem).join('') : '<p class="sub">Todavía no hay registros.</p>';
  const tasks = [...(p.tasks || [])].sort((a, b) => (a.due + a.time).localeCompare(b.due + b.time));
  const tasksHtml = tasks.length
    ? `<h2>Tareas</h2><div class="card" style="padding: 4px 16px"><ul class="history">${tasks
        .map(
          (t) => `<li><span>${taskState(t, today) === 'later' ? '🗓️' : '⏰'}</span>
            <div style="flex: 1"><div>${esc(t.title)}</div>
            ${t.detail ? `<div class="sub">${esc(t.detail)}</div>` : ''}
            <div class="when">${esc(taskText(t, today, gTime()))}</div>
            ${timeEditHtml(p.id, t)}
            <div class="row" style="margin-top: 6px">
              ${
                t.recheck
                  ? `<button class="btn secondary" data-action="rc-yes" data-id="${p.id}" data-tid="${t.id}">✓ Sí, ya se puede</button>
              <button class="btn secondary" data-action="rc-no" data-id="${p.id}" data-tid="${t.id}">⏳ Todavía no</button>`
                  : `<button class="btn secondary" data-action="task-done" data-id="${p.id}" data-tid="${t.id}">✓ ${t.guide ? 'Hecho' : 'Hecha'}</button>
              ${t.retry ? `<button class="btn secondary" data-action="task-later" data-id="${p.id}" data-tid="${t.id}">⏳ Todavía no (${t.retry} d)</button>` : ''}`
              }
              <button class="btn secondary" data-action="task-del" data-id="${p.id}" data-tid="${t.id}" aria-label="Borrar tarea">🗑</button>
            </div></div></li>`,
        )
        .join('')}</ul></div>`
    : '';

  return `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1></h1>
      <button class="icon-btn" data-action="edit" data-id="${p.id}" aria-label="Editar">✏️</button></div>
    <div class="card">
      ${photoHtml(p, 'hero')}
      <div class="detail-body">
        <h1>${esc(p.name)}</h1>
        <div class="sub">${esc([p.sci, placementOf(p.placement).label].filter(Boolean).join(' · '))}</div>
        <span class="chip ${st.state}">${statusText(st, p.water)}</span>
        <div class="facts">
          <div class="fact"><span class="sub">${p.water ? 'Renovar el agua' : 'Frecuencia'}</span><b>Cada ${p.everyDays} ${p.everyDays === 1 ? 'día' : 'días'}</b>${
            p.auto ? '<span class="sub">automática</span>' : ''
          }</div>
          <div class="fact"><span class="sub">${p.water ? 'Último cambio de agua' : 'Último riego'}</span><b>${fmtDay(p.lastWatered)}</b></div>
          <div class="fact"><span class="sub">${p.water ? 'Próximo cambio' : 'Próximo riego'}</span><b>${fmtDay(nextDue(p))}</b></div>
          <div class="fact"><span class="sub">Aviso</span><b>${pad(data.settings.hour)}:${pad(data.settings.minute)}</b></div>
        </div>
        ${
          p.calibN
            ? `<p class="hint" style="margin: 10px 0 0">Aprendí el ritmo de esta planta en ${p.calibN} ${p.calibN === 1 ? 'riego' : 'riegos'}: ${
                (p.calib || 1) > 1 ? 'necesita menos agua' : (p.calib || 1) < 1 ? 'necesita más agua' : 'va bien'
              } que lo típico de su especie (×${(p.calib || 1).toFixed(2)}).
              <button class="btn secondary" style="margin-left: 6px" data-action="calib-reset" data-id="${p.id}">Restablecer</button></p>`
            : ''
        }
        <button class="btn blue block" style="margin-top: 10px" data-action="water" data-id="${p.id}">${p.water ? '🔄 Ya renové el agua' : '💧 Ya la regué'}</button>
        <button class="btn secondary block" style="margin-top: 8px" data-action="nov-start" data-id="${p.id}">🩺 Sumar novedad</button>
      </div>
    </div>
    ${zoneCardHtml(p)}
    ${p.water ? waterCardHtml(p) : care ? `<div style="margin-top: 12px">${careCardHtml(care, placementOf(p.placement), { wiki: sp?.wiki })}</div>` : ''}
    ${growthCardHtml(p)}
    ${seasonCardHtml(p)}
    ${guideCardHtml(p)}
    ${p.water ? '' : `<details class="card setup"><summary><b>🌿 ¿La ves decaída?</b></summary><p class="sub" style="margin: 8px 0 0">Las plantas avisan: hoja caída o torcida suele ser sed. Antes de regar, metele el dedo 2 o 3 cm en la tierra. <b>Seca:</b> regala un riego a fondo y casi siempre se recupera en unas horas. <b>Húmeda:</b> no la riegues. El exceso de agua también las hace decaer (hojas amarillas, tallos marrones o blandos). Revisá drenaje, luz y calor, y si sigue mal sumá una novedad con fotos. Respetá el plan: regar por las dudas es lo que más plantas arruina.</p></details>`}
    ${tasksHtml}
    <h2>Historial</h2>
    <div class="card" style="padding: 4px 16px"><ul class="history">${hist}</ul></div>
    <div class="row" style="margin-top: 12px">
      <input type="text" id="note" placeholder="Agregar nota (abono, poda, plaga…)" maxlength="140" />
      <button class="btn secondary" style="flex: none" data-action="add-note" data-id="${p.id}">Guardar</button>
    </div>`;
}

function statusBox() {
  const d = draft;
  if (d.status === 'identifying') return '<div class="status">🔎 Identificando la planta…</div>';
  if (d.status === 'nokey')
    return `<div class="status warn">Para reconocerla por foto necesito tu clave gratuita de PlantNet.
      <button type="button" class="btn" data-action="settings">Cargarla</button></div>`;
  if (d.status === 'offline')
    return `<div class="status warn">Sin conexión: no puedo reconocerla ahora. Elegí la especie de la lista de abajo
      o probá de nuevo con wifi. <button type="button" class="btn" data-action="retry-id">Reintentar</button></div>`;
  if (d.status === 'manual')
    return '<div class="status">✍️ Escribí abajo el nombre que ya conocés (común o científico). Si no está en mi lista, igual la guardo con ese nombre y, si tenés Gemini, busco sus cuidados.</div>';
  if (d.status === 'nomatch')
    return '<div class="status warn">No reconocí una planta en esa foto. Si ya sabés cómo se llama, escribí el nombre abajo en “Especie”. O probá con una hoja o flor de cerca.</div>';
  if (d.status === 'error')
    return `<div class="status warn">${esc(d.msg)} <button type="button" class="btn" data-action="retry-id">Reintentar</button></div>`;
  return '';
}

function waterBoxHtml(d) {
  const t = data.climate?.avgTemp;
  const sug = waterRenewDays(t);
  const fit = waterFit({ sci: d.sci, species: d.speciesText, name: d.name });
  return `<div class="auto-box">💧 Planta en agua: te aviso para <b>renovar el agua</b>, no para regar.
      <span class="sub">${Number.isFinite(t) ? `Con ${Math.round(t)} °C de media conviene cada ~${sug} días.` : 'Elegí tu ubicación en Ajustes para sugerirte según el clima.'} Se ajusta a mano acá abajo.</span></div>
    <div><label for="f-every">Renovar el agua cada (días)</label>
      <input type="number" id="f-every" min="1" max="60" inputmode="numeric" value="${esc(d.everyDays)}" required /></div>
    <div class="care"><p class="sub" style="margin: 0 0 6px">${esc(fit.text)}</p>
      <ul class="notes">${WATER_TIPS.map((x) => `<li>💧 ${esc(x)}</li>`).join('')}</ul>
      <p class="hint" style="margin: 6px 0 0">Reglas generales de cultivo en agua. Cuando la guardes, desde su ficha podés pedirle a Gemini recomendaciones específicas de esta especie.</p></div>`;
}

function careZoneHtml() {
  const d = draft;
  if (d.medium === 'agua') return waterBoxHtml(d);
  const care = draftCare();
  const pl = placementOf(d.placement);
  const t = data.climate?.avgTemp;
  const suggested = care ? adjustedDays(care.days, pl, t) : null;

  const every = care && d.auto
    ? `<div class="auto-box">💧 Regar cada <b>${suggested} ${suggested === 1 ? 'día' : 'días'}</b>
        <span class="sub">${Number.isFinite(t) ? `según ${Math.round(t)} °C de media y el lugar` : 'elegí tu ubicación en Ajustes para afinarlo con el clima'}</span></div>`
    : `<div><label for="f-every">Regar cada (días)</label>
        <input type="number" id="f-every" min="1" max="365" inputmode="numeric" value="${esc(d.everyDays)}" required /></div>`;

  return `${care ? careCardHtml(care, pl) : ''}
      ${
        care
          ? `<label class="check"><input type="checkbox" id="f-auto" ${d.auto ? 'checked' : ''} /> Frecuencia automática
              <span class="sub">(se ajusta sola con el clima)</span></label>`
          : ''
      }
      ${every}`;
}

function refreshCareZone() {
  const z = document.getElementById('care-zone');
  if (z) z.innerHTML = careZoneHtml();
  const nm = document.getElementById('f-name');
  if (nm && !draft.nameTouched) nm.value = draft.name;
  document.querySelectorAll('.pchip').forEach((c) => c.classList.toggle('on', c.dataset.id === draft.placement));
}

function zoneChipsHtml(sel) {
  return `${(data.zones || [])
    .map((z) => `<button type="button" class="pchip ${sel === z.id ? 'on' : ''}" data-action="zone-pick" data-id="${esc(z.id)}"><span>${z.outdoor ? '🌤️' : '🏠'}</span>${esc(z.name)}</button>`)
    .join('')}<button type="button" class="pchip ${!sel ? 'on' : ''}" data-action="zone-pick" data-id=""><span>❔</span>Todavía no sé / sin definir</button>`;
}


function aiBoxHtml() {
  const d = draft;
  const key = hasGemini();
  const zones = data.zones || [];
  const info = d.aiInfo;
  let res = '';
  if (info && d.aiCare) {
    const c = d.aiCare;
    const icon = { bien: '✅', ojo: '⚠️', mal: '❌' };
    const rows = (info.lugares || [])
      .map((l) => ({ l, z: zoneOf(zones, l.id) }))
      .filter((x) => x.z)
      .map(({ l, z }) => `<li>${icon[l.encaja]} <b>${esc(z.name)}</b>: ${esc(l.motivo)}</li>`)
      .join('');
    const best = zoneOf(zones, info.mejor);
    res = `<div class="card" style="padding: 14px; margin-top: 10px">
      <b>🌿 ${esc(info.common || info.sci)}</b> <span class="sub">· ${esc(info.sci)}${info.family ? ` · ${esc(info.family)}` : ''} · seguridad ${esc(c.confidence)}</span>
      <p class="sub" style="margin: 6px 0">Riego base: cada ${c.days} días · luz: ${esc(lightLabel(c.light).toLowerCase())} · aguanta desde ${c.minTemp} °C${Number.isFinite(c.maxTemp) ? ` hasta ${c.maxTemp} °C` : ''} · humedad ${esc(c.humidity)}${c.outdoorOk ? ' · puede estar afuera' : ' · mejor adentro'}</p>
      ${info.resumen ? `<p style="margin: 6px 0">${esc(info.resumen)}</p>` : ''}
      ${rows ? `<ul class="notes">${rows}</ul>` : ''}
      ${c.tips?.length ? `<ul class="notes">${c.tips.map((t) => `<li>🌱 ${esc(t)}</li>`).join('')}</ul>` : ''}
      ${best ? `<button type="button" class="btn secondary block" data-action="ai-zone" data-id="${esc(best.id)}" style="margin-top: 8px">📍 Ponerla en: ${esc(best.name)}</button>` : ''}
      <p class="hint" style="margin: 8px 0 0">Es una orientación de Gemini: verificá lo importante. Los cuidados quedan guardados al agregar la planta.</p></div>`;
  }
  return `<div id="ai-box">
    <button type="button" class="btn ${info ? 'secondary ' : ''}block" data-action="ai-species" ${d.aiBusy ? 'disabled' : ''}>${d.aiBusy ? '🔎 Consultando a Gemini… (hasta 2 min)' : info ? '🔄 Consultar de nuevo' : `🔎 Que Gemini me diga qué necesita${zones.length ? ' y dónde ponerla' : ''}`}</button>
    <p class="hint" style="margin: 6px 0 0">${key ? 'Escribí el nombre científico o común (o sacá una foto) y Gemini confirma la especie y te dice qué necesita según los lugares de tu casa.' : 'Para esto necesito tu clave de Gemini (Ajustes).'}</p>
    ${d.aiMsg ? `<div class="status warn">${esc(d.aiMsg)}</div>` : ''}${res}</div>`;
}

function viewForm() {
  const d = draft;
  const editing = !!d.id;
  const cands = d.candidates.length
    ? `<label>¿Cuál es?</label><div class="cands">${d.candidates
        .map(
          (c, i) => `<button type="button" class="cand ${d.sci === c.sci ? 'on' : ''}" data-action="pick-cand" data-i="${i}">
            <b>${esc(c.common || c.sci)}</b>
            <span class="sub">${esc(c.sci)} · ${Math.round(c.score * 100)}% de coincidencia</span></button>`,
        )
        .join('')}</div>
      <button type="button" class="btn secondary block" data-action="not-these">❌ Ninguna es: escribir el nombre yo</button>`
    : '';

  return `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1>${editing ? 'Editar planta' : 'Nueva planta'}</h1></div>
    <form id="form" class="stack" autocomplete="off">
      <button type="button" class="photo-pick" data-action="pick-photo">
        ${d.photo ? `<img src="${d.photo}" alt="" />` : '<span>📷<br /><b>Sacale una foto</b><br /><span class="sub">y la reconozco</span></span>'}
      </button>
      <input type="file" id="photo-input" accept="image/*" hidden />
      ${statusBox()}
      ${cands}
      <div><label for="f-species">Nombre científico o común</label>
        <input type="text" id="f-species" list="species-list" maxlength="60" value="${esc(d.speciesText)}" placeholder="Ej: Dieffenbachia seguine, o escribí cualquier nombre" />
        <datalist id="species-list">${allNames().map((n) => `<option value="${esc(n)}"></option>`).join('')}</datalist></div>
      ${aiBoxHtml()}
      <div><label for="f-name">Nombre *</label>
        <input type="text" id="f-name" required maxlength="40" value="${esc(d.name)}" placeholder="Ej: Monstera del living" /></div>
      <label>¿Cómo la cultivás?</label>
      <div class="pchips">
        <button type="button" class="pchip ${d.medium !== 'agua' ? 'on' : ''}" data-action="medium" data-id="tierra"><span>🌱</span>En tierra</button>
        <button type="button" class="pchip ${d.medium === 'agua' ? 'on' : ''}" data-action="medium" data-id="agua"><span>💧</span>En agua (frasco)</button>
      </div>
      ${
        (data.zones || []).length
          ? `<label>Lugar en mi casa</label>
      <div class="pchips" id="zone-chips">${zoneChipsHtml(d.zone)}</div>`
          : ''
      }
      <label>¿Dónde está? <span class="sub">(tipo de lugar, para ajustar riego y clima)</span></label>
      <div class="pchips">${PLACEMENTS.map(
        (x) => `<button type="button" class="pchip ${d.placement === x.id ? 'on' : ''}" data-action="placement" data-id="${x.id}">
          <span>${x.icon}</span>${esc(x.label)}</button>`,
      ).join('')}</div>
      <div id="care-zone" class="stack">${careZoneHtml()}</div>
      <div><label for="f-last">${d.medium === 'agua' ? 'Último cambio de agua' : 'Último riego'}</label>
        <input type="date" id="f-last" max="${dateStr()}" value="${esc(d.lastWatered)}" required /></div>
      <button class="btn block" type="submit" style="margin-top: 18px">${editing ? 'Guardar cambios' : 'Agregar planta'}</button>
      ${editing ? `<button class="btn danger block" type="button" data-action="delete" data-id="${d.id}">Eliminar planta</button>` : ''}
    </form>`;
}

/** Resumen de tareas: lo de hoy y atrasado, agrupado por planta o proyecto, y lo que viene en la semana. */
function viewTareas() {
  const today = dateStr();
  const groups = (items) => {
    const by = new Map();
    for (const it of items) {
      if (!by.has(it.plant.id)) by.set(it.plant.id, { h: it.plant, tasks: [] });
      by.get(it.plant.id).tasks.push(it.task);
    }
    return [...by.values()];
  };
  const card = (h, t) => {
    const isPj = !!getProject(h.id);
    const short = (t.detail || '').length > 140 ? `${t.detail.slice(0, 140)}…` : t.detail || '';
    return `<div class="card task-card">
      <b>${taskState(t, today) === 'late' ? '⏰' : '📋'} ${esc(t.title)}</b>
      ${short ? `<p class="sub" style="margin: 4px 0 0">${esc(short)}</p>` : ''}
      <div class="when">${esc(taskText(t, today, gTime()))}</div>
      <div class="row">
        <button class="btn secondary" data-action="task-done" data-id="${h.id}" data-tid="${t.id}">✓ Hecha</button>
        <button class="btn secondary" data-action="task-move" data-to="1" data-id="${h.id}" data-tid="${t.id}">Mañana</button>
        <button class="btn secondary" data-action="task-move" data-to="sat" data-id="${h.id}" data-tid="${t.id}">Sábado</button>
        ${isPj ? `<button class="btn secondary" data-action="pj-task-photo" data-id="${h.id}" data-tid="${t.id}">📷 Foto</button>` : ''}
      </div></div>`;
  };
  const block = (g) => `<div class="grp"><a href="#/${getProject(g.h.id) ? 'proyecto' : 'p'}/${g.h.id}">${getProject(g.h.id) ? esc(g.h.icon || '🌱') : '🌿'} ${esc(g.h.name)}</a> <span class="sub">· ${g.tasks.length === 1 ? '1 tarea' : `${g.tasks.length} tareas`}</span></div>${g.tasks.map((t) => card(g.h, t)).join('')}`;
  const now = dueTasks(holders(), today);
  const soon = [];
  for (const h of holders()) for (const t of h.tasks || []) {
    const d = daysBetween(today, t.due);
    if (d > 0 && d <= 7) soon.push({ plant: h, task: t });
  }
  soon.sort((a, b) => a.task.due.localeCompare(b.task.due));
  const ng = groups(now);
  return `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1>Resumen de tareas</h1></div>
    <p class="sub">${now.length ? `${now.length === 1 ? '1 tarea' : `${now.length} tareas`} de hoy o atrasadas, en ${ng.length === 1 ? '1 planta o proyecto' : `${ng.length} plantas o proyectos`}.` : '¡Todo al día por hoy! 🎉'}</p>
    ${now.length ? `<button class="btn secondary block" data-action="tasks-saturday">Pasar todo al sábado ${esc(fmtDay(nextSaturday(today)))}</button>` : ''}
    ${ng.map(block).join('')}
    ${soon.length ? `<h2>Esta semana</h2>${soon.map((it) => `<div class="card task-card"><a href="#/${getProject(it.plant.id) ? 'proyecto' : 'p'}/${it.plant.id}"><b>${esc(it.plant.name)}</b></a> — ${esc(it.task.title)}<div class="when">${esc(taskText(it.task, today, gTime()))}</div></div>`).join('')}` : ''}`;
}

function viewLugares() {
  const zones = data.zones || [];
  const rows = data.plants.map((p) => ({ p, a: assess(p, careOf(p), zones, data.climate) }));
  const count = (st) => rows.filter((r) => r.a.state === st).length;
  const toMove = rows.filter((r) => r.a.move && r.a.state !== 'sin-lugar');
  const plantsHtml = rows.length
    ? rows
        .map(
          ({ p, a }) => `<div class="card" style="padding: 12px; margin-top: 8px">
        <b>${esc(p.name)}</b> ${a.zone ? '' : '<span class="chip soon">sin lugar</span>'}
        <select data-zone-sel="${p.id}" style="margin-top: 6px">${zoneOptions(p.zone)}</select>
        ${zoneAssessHtml(p)}</div>`,
        )
        .join('')
    : '<p class="sub">Todavía no cargaste plantas.</p>';
  const zoneEdit = zones
    .map(
      (z) => `<div class="card" style="padding: 12px; margin-top: 8px">
        <input type="text" data-zid="${esc(z.id)}" data-zf="name" value="${esc(z.name)}" maxlength="60" aria-label="Nombre del lugar" />
        <label style="margin-top: 8px">Luz que recibe</label>
        <select data-zid="${esc(z.id)}" data-zf="light">${LIGHT_OPTIONS.map(([v, l]) => `<option value="${v}" ${Math.round(z.light) === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>
        <label class="check" style="margin-top: 8px"><input type="checkbox" data-zid="${esc(z.id)}" data-zf="outdoor" ${z.outdoor ? 'checked' : ''} /> Está afuera (le llega la lluvia y el frío)</label>
        ${z.outdoor ? `<label class="check"><input type="checkbox" data-zid="${esc(z.id)}" data-zf="covered" ${z.covered ? 'checked' : ''} /> Tiene techo (casi no le llega la lluvia, salvo con viento)</label>` : ''}
        <label class="check"><input type="checkbox" data-zid="${esc(z.id)}" data-zf="hot" ${z.hot ? 'checked' : ''} /> Es un lugar caluroso (plantas que no toleran ~30 °C sufren)</label>
        <label style="margin-top: 8px">Horas de sol (estimadas)</label>
        <input type="text" data-zid="${esc(z.id)}" data-zf="sun" value="${esc(z.sun)}" maxlength="120" />
        <label style="margin-top: 8px">Nota</label>
        <input type="text" data-zid="${esc(z.id)}" data-zf="note" value="${esc(z.note)}" maxlength="200" />
        <button class="btn danger block" style="margin-top: 8px" data-action="zone-del" data-id="${esc(z.id)}">Borrar este lugar</button></div>`,
    )
    .join('');
  return `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1>Lugares de mi casa</h1></div>
    <div class="card" style="padding: 16px">
      <b>Resumen</b>
      <p class="sub" style="margin: 4px 0 0">${count('bien')} bien ubicadas · ${count('ojo') + count('mal')} para revisar · ${count('sin-lugar')} sin lugar definido${count('sin-datos') ? ` · ${count('sin-datos')} sin datos de la especie` : ''}</p>
      ${toMove.length ? `<p style="margin: 8px 0 0">➡️ <b>Conviene mover:</b> ${toMove.map((r) => `${esc(r.p.name)} → ${esc(r.a.move.zone.name)}`).join(' · ')}</p>` : ''}
      <p class="hint" style="margin: 8px 0 0">Las horas de sol de cada lugar son estimaciones (armadas con fotos a distintas horas) y cambian con la estación. Corregilas abajo cuando veas algo distinto.</p>
    </div>
    <h2>Mis plantas</h2>${plantsHtml}
    <h2>Los lugares</h2>${zoneEdit}
    <div class="row" style="margin-top: 10px"><button class="btn secondary" data-action="zone-add">+ Agregar un lugar</button>
      <button class="btn secondary" data-action="zone-reset">Recuperar los originales</button></div>`;
}

function viewSettings() {
  const native = isNative();
  const permText = !native
    ? 'Las notificaciones funcionan solo en la app de Android.'
    : perm === 'granted'
      ? '✅ Notificaciones activadas'
      : perm === 'denied'
        ? '⛔ Bloqueadas. Activalas desde Ajustes de Android → Apps → Plantas → Notificaciones.'
        : '🔔 Todavía no diste permiso.';
  const species = Object.values(data.species);
  const c = data.climate;

  return `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1>Ajustes</h1></div>

    <div class="card" style="padding: 16px">
      <b>📍 Mi ubicación</b>
      <p class="sub" style="margin: 4px 0 10px">${
        data.place
          ? `${esc(data.place.name)}${c ? ` · ${Math.round(c.avgTemp)} °C de media, mínima de ${Math.round(c.minNext3)} °C en 3 días` : ''}`
          : 'Todavía no elegiste. La uso para ajustar el riego al clima y avisarte de heladas.'
      }</p>
      ${c ? `<p class="hint" style="margin: 0 0 10px">Pronóstico de ${c.days.length} días actualizado ${ago(c.fetchedAt)}. Lo uso para calcular cada riego día por día.</p>` : ''}
      <button class="btn secondary block" data-action="use-gps">Usar mi ubicación actual</button>
      <div class="row" style="margin-top: 10px">
        <input type="text" id="city-q" placeholder="O buscá tu ciudad" maxlength="60" />
        <button class="btn secondary" style="flex: none" data-action="search-city">Buscar</button>
      </div>
      ${cityMsg ? `<p class="hint">${esc(cityMsg)}</p>` : ''}
      <div class="stack" style="margin-top: 8px">${cityResults
        .map((r, i) => `<button class="btn secondary block" data-action="pick-city" data-i="${i}" style="justify-content: flex-start; text-align: left">${esc(r.name)}</button>`)
        .join('')}</div>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>🔎 Reconocimiento de plantas (PlantNet)</b>
      <label for="s-key" style="margin-top: 10px">Clave de la API</label>
      <input type="password" id="s-key" value="${esc(data.keys.plantnet)}" placeholder="Pegá tu clave" autocomplete="off" />
      <button class="btn secondary block" style="margin-top: 10px" data-action="test-key">Probar clave</button>
      ${keyMsg ? `<p class="status ${keyMsg.startsWith('✅') ? '' : 'warn'}" style="margin-top: 10px">${esc(keyMsg)}</p>` : ''}
      <p class="hint">Es gratis: creás una cuenta en my.plantnet.org y copiás la clave de “API”. Queda guardada solo en tu celular.</p>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>🤖 Cuidados con IA (Gemini)</b>
      <p class="sub" style="margin: 4px 0 8px">Para las plantas que mi tabla no conoce bien, le pregunto a Gemini cada cuánto regarla y qué luz necesita, una sola vez por especie. Después se ajusta sola al clima y a la estación.</p>
      <label for="s-gkey">Clave de la API de Gemini</label>
      <input type="password" id="s-gkey" value="${esc(data.keys.gemini)}" placeholder="Pegá tu clave" autocomplete="off" />
      <button class="btn secondary block" style="margin-top: 10px" data-action="test-gkey">Probar clave</button>
      ${gMsg ? `<p class="status ${gMsg.startsWith('✅') ? '' : 'warn'}" style="margin-top: 10px">${esc(gMsg)}</p>` : ''}
      <p class="hint">Se saca gratis en aistudio.google.com → “Get API key” (es distinta de tu suscripción de Google AI Plus). Solo se envía el nombre de la especie, dónde la tenés y el clima general: nunca fotos ni datos tuyos. En el plan gratis Google puede usar esos textos para mejorar sus productos.</p>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <label for="s-time" style="margin-top: 0">Hora de todos los avisos</label>
      <input type="time" id="s-time" value="${pad(data.settings.hour)}:${pad(data.settings.minute)}" />
      <p class="hint">El aviso de la mañana (riegos, tareas y mediciones pendientes) sale a esta hora y se repite cada día mientras quede algo sin hacer. En el modo de un aviso por cosa, la hora de cada tarea se puede cambiar en la propia tarea. Las alertas de calor, helada y tormenta tienen su horario propio.</p>
      <p style="margin-bottom: 8px">${permText}</p>
      <div class="stack">
        ${native && perm !== 'granted' ? '<button class="btn block" data-action="ask-perm">Activar notificaciones</button>' : ''}
        ${native && perm === 'granted' ? '<button class="btn secondary block" data-action="test-notif">Probar notificación (5 s)</button>' : ''}
      </div>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>🔔 Cómo te aviso</b>
      <select id="s-notif" style="margin-top: 10px">
        <option value="resumen" ${data.settings.notifMode === 'separados' ? '' : 'selected'}>Un solo aviso por la mañana con todo lo pendiente (recomendado)</option>
        <option value="separados" ${data.settings.notifMode === 'separados' ? 'selected' : ''}>Un aviso por cada planta y tarea</option>
      </select>
      <p class="hint">Con el resumen, al tocar el aviso se abre el inicio y ves todo junto: lo atrasado y lo de hoy. Las alertas de helada, calor y tormenta siguen llegando aparte.</p>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>🔋 Para que los avisos nunca fallen</b>
      <p class="sub" style="margin: 4px 0 8px">Los avisos los dispara el sistema aunque la app esté cerrada. Pero Samsung a veces “duerme” las apps que no usás y eso puede frenarlos. Se arregla una sola vez:</p>
      <ol class="steps">
        <li>Mantené apretado el ícono de <b>Plantas</b> → <b>Información de la app</b> → <b>Batería</b> → elegí <b>Sin restricciones</b>.</li>
        <li>Abrí <b>Ajustes del celu → Cuidado del dispositivo → Batería → Límites de uso en segundo plano</b>. Si Plantas está en “Apps en suspensión”, sacala. Y apagá “Poner en suspensión las apps que no uso”.</li>
        <li>En <b>Información de la app → Notificaciones</b>, dejá todo activado.</li>
      </ol>
      ${
        native && exactAlarm !== 'unsupported'
          ? exactAlarm === 'granted'
            ? '<p class="status">✅ Avisos a la hora exacta: permitido.</p>'
            : '<p class="status warn">Android todavía no me deja avisar a la hora exacta: puede demorar los avisos varios minutos.</p><button class="btn block" style="margin-top: 8px" data-action="exact-alarm">Permitir “Alarmas y recordatorios”</button>'
          : ''
      }
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>📚 Mi base de plantas</b>
      <p class="sub" style="margin: 4px 0 8px">Las especies que fuiste sumando quedan guardadas con sus cuidados y funcionan sin internet. Cuando hay wifi se completan solas.</p>
      ${
        species.length
          ? `<ul class="history">${species
              .map(
                (s) => `<li><span>${s.wiki ? '✅' : '⏳'}</span><div><div><i>${esc(s.sci)}</i></div>
                  <div class="when">${s.wiki ? 'Ficha completa' : 'Pendiente de completar con wifi'}</div></div></li>`,
              )
              .join('')}</ul>`
          : '<p class="sub">Todavía no hay especies.</p>'
      }
      ${online() && species.some((s) => !s.wiki) ? '<button class="btn secondary block" style="margin-top: 10px" data-action="sync-now">Completar ahora</button>' : ''}
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>🏡 Lugares de mi casa</b>
      <p class="sub" style="margin: 4px 0 8px">Patio, borde de la ventana, planta baja y alta, con sus horas de sol. La app los usa para decirte si cada planta está bien ubicada y a dónde moverla.</p>
      <button class="btn block" data-action="lugares">Ver y completar ubicaciones</button>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>☁️ Respaldo automático en GitHub</b>
      <p class="hint" style="margin-top: 4px">Una vez por día, al abrir la app con internet, copia tus plantas y proyectos a un repositorio <b>privado</b> tuyo. Si cambiás de celu o reinstalás, los traés con un botón. Fotos incluidas (puede pesar). Tu clave de PlantNet/Gemini no se sube.</p>
      <label for="s-grepo" style="margin-top: 10px">Repositorio (usuario/nombre)</label>
      <input type="text" id="s-grepo" value="${esc(data.keys.githubRepo || '')}" placeholder="tarpingiuliano-beep/respaldo-plantas" autocomplete="off" autocapitalize="off" />
      <label for="s-gtoken" style="margin-top: 10px">Token de GitHub</label>
      <input type="password" id="s-gtoken" value="${esc(data.keys.github || '')}" placeholder="github_pat_…" autocomplete="off" />
      <label style="display: flex; gap: 8px; align-items: center; margin-top: 10px"><input type="checkbox" id="s-gauto" ${data.keys.githubAuto !== false ? 'checked' : ''} /> Respaldar solo cada día</label>
      <button class="btn block" style="margin-top: 10px" data-action="cloud-save" ${cloudBusy ? 'disabled' : ''}>${cloudBusy ? 'Subiendo…' : 'Guardar y respaldar ahora'}</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="cloud-restore">Restaurar desde GitHub</button>
      <p class="sub" style="margin-top: 8px">${data.lastCloudBackup ? `Último respaldo en GitHub: ${esc(fmtWhen(data.lastCloudBackup))}` : 'Todavía no hay respaldo en GitHub.'}</p>
      ${cloudMsg ? `<p class="status ${cloudMsg.startsWith('✅') ? '' : 'warn'}" style="margin-top: 6px">${esc(cloudMsg)}</p>` : data.cloudError ? `<p class="status warn" style="margin-top: 6px">Último intento automático falló: ${esc(data.cloudError)}</p>` : ''}
      <details style="margin-top: 10px"><summary class="sub">Cómo configurarlo (una sola vez)</summary>
        <p class="hint">1) En github.com creá un repositorio nuevo, <b>Private</b> (por ejemplo respaldo-plantas), con un README para que no esté vacío.<br>2) Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token. En “Repository access” elegí <b>Only select repositories</b> y ese repo; en Permissions → Repository permissions poné <b>Contents: Read and write</b>.<br>3) Copiá el token (empieza con github_pat_) y pegalo acá junto al nombre del repo. El token queda solo en este celular.</p>
      </details>
    </div>

    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>💾 Respaldo</b>
      <p class="sub" style="margin: 4px 0 8px">${data.plants.length} plantas · ${species.length} especies guardadas. ${lastBackupText(data.lastBackup)}</p>
      <p class="hint" style="margin-top: 0">Si desinstalás la app o cambiás de celu, se pierde todo. El archivo no incluye tu clave de PlantNet.</p>
      <button class="btn block" data-action="backup-save">Guardar respaldo</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="backup-pick">Restaurar desde un archivo</button>
      <input type="file" id="backup-input" accept=".json,application/json" hidden />
      ${backupMsg ? `<p class="status ${backupMsg.startsWith('✅') ? '' : 'warn'}" style="margin-top: 10px">${esc(backupMsg)}</p>` : ''}
      ${
        pendingRestore
          ? `<div class="banner" style="display: block; margin-top: 10px">
              <b>Este respaldo tiene ${pendingRestore.summary.plants} plantas, ${pendingRestore.summary.projects || 0} proyectos y ${pendingRestore.summary.species} especies</b>
              ${pendingRestore.backup.exportedAt ? `<div class="sub">Guardado el ${esc(fmtWhen(pendingRestore.backup.exportedAt))}</div>` : ''}
              <div class="stack" style="margin-top: 10px">
                <button class="btn block" data-action="restore-merge">Sumar a lo que ya tengo</button>
                <button class="btn danger block" data-action="restore-replace">Reemplazar todo (borra lo actual)</button>
                <button class="btn secondary block" data-action="restore-cancel">Cancelar</button>
              </div></div>`
          : ''
      }
    </div>

    <p class="hint" style="text-align: center; margin-top: 18px">Plantas · build ${esc(__BUILD__)}</p>`;
}



/* ---------- cuidados de temporada y calendario ---------- */

const thisMonth = () => new Date().getMonth() + 1;

const REPRO_KINDS = ['sembrar', 'esquejes', 'dividir', 'hijuelos', 'acodo', 'semillas'];

/** Temporada de reproducción de la especie y botones para empezar un proyecto cuando yo quiera. */
function seasonCardHtml(p) {
  const ex = seasonOf(p);
  const events = ex ? eventsOf(ex).filter((e) => REPRO_KINDS.includes(e.kind)) : [];
  const now = thisMonth();
  const lines = events.length
    ? events.map((e) => `<div class="ev"><b>${e.icon} ${esc(e.label)}</b> <span class="sub">${esc(monthsText(e.months))}${e.months.includes(now) ? ' · ahora es temporada' : ''}</span></div>`).join('')
    : `<p class="sub" style="margin: 6px 0 0">${p.sci ? (data.keys.gemini ? 'Todavía no tengo la temporada de esta especie; la pido a Gemini cuando haya conexión.' : 'Con la clave de Gemini (Ajustes) te muestro en qué meses se pueden sacar esquejes y semillas de esta planta.') : 'Cuando la planta tenga especie te muestro su temporada.'}</p>`;
  return `<div class="card season" style="padding: 14px; margin-top: 12px">
      <div class="care-head"><b>✂️ Multiplicar esta planta</b>${ex ? `<span class="sub">Gemini · seguridad ${esc(ex.confidence)}</span>` : ''}</div>
      ${lines}
      <div class="row" style="margin-top: 10px; flex-wrap: wrap; gap: 8px">
        <button class="btn" data-action="multiply" data-id="${p.id}" data-kind="esqueje">✂️ Sacar esquejes</button>
        <button class="btn secondary" data-action="multiply" data-id="${p.id}" data-kind="semilla">🌰 Sacar semillas</button>
      </div>
      <p class="hint" style="margin: 8px 0 0">Armo un proyecto con pasos y avisos cuando vos lo decidas; no te lo recomiendo yo.</p></div>`;
}

let growPhoto = '';
let growOpen = '';

function showGrowPhoto() {
  const box = document.getElementById('g-photo-prev');
  if (box) box.innerHTML = growPhoto ? `<img src="${growPhoto}" alt="" class="g-prev" />` : '';
}

/** Medidas y fotos para ver cómo crece cada planta. */
function growthCardHtml(p) {
  const today = dateStr();
  const tr = p.track || { every: TRACK_EVERY, next: today, on: true };
  const list = p.growth || [];
  const due = tr.on !== false && daysBetween(today, tr.next) <= 0;
  const last = list[0];
  const withCm = list.filter((g) => Number.isFinite(g.cm));
  const delta = withCm.length >= 2 ? withCm[0].cm - withCm[withCm.length - 1].cm : null;
  const sub = tr.on === false ? 'sin pedidos' : due ? 'toca medirla' : `próxima: ${fmtDay(tr.next)}`;
  const opts = [[7, 'cada semana'], [15, 'cada 15 días'], [30, 'cada mes'], [60, 'cada 2 meses'], [90, 'cada 3 meses'], [0, 'no pedirme']]
    .map(([v, l]) => `<option value="${v}" ${(tr.on === false ? 0 : tr.every) === v ? 'selected' : ''}>${l}</option>`)
    .join('');
  return `<details class="card" id="grow-box" style="padding: 14px; margin-top: 12px" ${due || growOpen === p.id ? 'open' : ''}>
      <summary><b>📏 Crecimiento</b> <span class="sub">· ${esc(sub)}${last && Number.isFinite(last.cm) ? ` · última: ${last.cm} cm` : ''}</span></summary>
      <div style="margin-top: 10px">
        <div class="row"><input type="number" id="g-cm" inputmode="decimal" step="0.5" min="0" placeholder="Altura en cm" />
          <button class="btn secondary" style="flex: none" data-action="grow-photo" data-id="${p.id}">📷 Foto</button></div>
        <div id="g-photo-prev">${growPhoto ? `<img src="${growPhoto}" alt="" class="g-prev" />` : ''}</div>
        <input type="text" id="g-note" maxlength="140" placeholder="Nota (hojas nuevas, flores…)" style="margin-top: 8px" />
        <input type="file" id="g-photo-input" accept="image/*" hidden />
        <button class="btn block" style="margin-top: 8px" data-action="grow-save" data-id="${p.id}">Guardar medida</button>
        ${delta !== null ? `<p class="sub" style="margin: 10px 0 0">Desde ${esc(fmtDay(withCm[withCm.length - 1].date))} creció <b>${delta >= 0 ? '+' : ''}${Math.round(delta * 10) / 10} cm</b>.</p>` : ''}
        ${list.length ? `<ul class="history" style="margin-top: 8px">${list.slice(0, 8).map((g) => `<li><span>📏</span><div><div>${Number.isFinite(g.cm) ? `<b>${g.cm} cm</b>` : 'Foto'}${g.note ? ` — ${esc(g.note)}` : ''}</div>${g.photo ? `<div class="thumbs"><img src="${g.photo}" alt="" /></div>` : ''}<div class="when">${esc(fmtDay(g.date))}</div></div></li>`).join('')}</ul>` : ''}
        <label for="g-every" style="margin-top: 10px">Pedirme una medida</label>
        <select id="g-every" data-id="${p.id}">${opts}</select>
      </div></details>`;
}

function evActions(p, e) {
  const gk = guideKindOf(e.kind);
  const guiding = p.guide && !p.guide.done && p.guide.kind === gk;
  return `<div class="row" style="margin: 6px 0 10px; flex-wrap: wrap; gap: 6px">
    ${gk && !guiding ? `<button class="btn" data-action="guide-start" data-id="${p.id}" data-kind="${e.kind}">🧭 Guiame paso a paso</button>` : ''}
    <button class="btn secondary" data-action="ev-done" data-id="${p.id}" data-kind="${e.kind}">✓ Lo hice</button>
    <button class="btn secondary" data-action="ev-later" data-id="${p.id}" data-kind="${e.kind}">⏳ Todavía no</button>
    <button class="btn secondary" data-action="ev-no" data-id="${p.id}" data-kind="${e.kind}">✗ Este año no</button></div>`;
}

function guideCardHtml(p) {
  const g = p.guide;
  if (!g) return '';
  const src = g.source === 'Gemini' ? `Gemini (seguridad ${g.confidence})` : 'plantilla general de la app';
  if (g.done) {
    return `<div class="card" style="padding: 14px; margin-top: 12px"><b>🧭 Guía terminada: ${esc(g.label)}</b>
      ${g.kind === 'semillas' ? `<button class="btn block" style="margin-top: 10px" data-action="guide-project" data-id="${p.id}">🌱 Armar proyecto de germinación</button>` : ''}
      <button class="btn secondary block" style="margin-top: 8px" data-action="guide-cancel" data-id="${p.id}">Cerrar</button></div>`;
  }
  return `<div class="card" style="padding: 14px; margin-top: 12px"><div class="care-head"><b>🧭 En curso: ${esc(g.label)}</b><span class="sub">${esc(src)}</span></div>
    <p class="sub" style="margin: 6px 0">Paso ${g.idx + 1} de ${g.steps.length}. Cuando termines cada uno, tocá "Hecho" en Tareas y te aviso el siguiente.</p>
    ${g.steps.map((x, i) => `<div style="margin-bottom: 4px">${i < g.idx ? '✅' : i === g.idx ? '▶️' : '⏳'} ${esc(x.titulo)}${x.espera_dias && i >= g.idx ? ` <span class="sub">(después, esperar ${x.espera_dias} d)</span>` : ''}</div>`).join('')}
    <button class="btn secondary block" style="margin-top: 8px" data-action="guide-cancel" data-id="${p.id}">Cancelar guía</button></div>`;
}

/* feedback de temporada (todavía no / este año no) */
let fb = null; // { id, kind, label, status, reason, busy, result }

function fbSheet() {
  if (!fb || !getPlant(fb.id)) return '';
  const p = getPlant(fb.id);
  if (fb.result) {
    const r = fb.result;
    return `<div class="sheet"><div class="sheet-body">
      <div class="sheet-head"><b>${esc(p.name)}: ${esc(fb.label)}</b></div>
      ${r.resumen ? `<p style="margin: 0 0 6px">${esc(r.resumen)}</p>` : ''}
      <p class="sub" style="margin: 0">Te lo vuelvo a proponer el <b>${esc(fmtDay(r.until))}</b>${r.ai ? ' (lo calculó Gemini con lo que escribiste)' : ''}.${r.queMirar ? ` Qué mirar: ${esc(r.queMirar)}` : ''}</p>
      ${r.stage ? `<p class="sub" style="margin: 6px 0 0">Anoté que la planta está en etapa <b>${esc(r.stage)}</b>.</p>` : ''}
      <button class="btn block" style="margin-top: 12px" data-action="fb-close">Listo</button></div></div>`;
  }
  return `<div class="sheet"><div class="sheet-body">
      <div class="sheet-head"><b>${esc(p.name)}: ${esc(fb.label)}</b><button class="icon-btn" data-action="fb-close" aria-label="Cerrar">✕</button></div>
      <p class="sub" style="margin: 0 0 6px">${fb.status === 'despues' ? 'Todavía no.' : 'Este año no.'} ¿Por qué? ${hasGemini() ? 'Gemini lo lee y decide cuándo volver a preguntarte.' : 'Sin clave de Gemini uso un plazo estándar, pero igual queda anotado.'}</p>
      <textarea id="fb-reason" rows="3" maxlength="300" placeholder="Ej: la planta es chica, todavía no tiene el tamaño" ${fb.busy ? 'disabled' : ''}>${esc(fb.reason)}</textarea>
      <button class="btn block" style="margin-top: 10px" data-action="fb-send" ${fb.busy ? 'disabled' : ''}>${fb.busy ? 'Pensando…' : 'Guardar'}</button></div></div>`;
}

async function ensureModel() {
  if (data.keys.gemini && !data.keys.geminiModel) {
    const t = await testGeminiKey(data.keys.gemini);
    if (t.ok) data.keys.geminiModel = t.model;
  }
  return !!(data.keys.gemini && data.keys.geminiModel);
}

async function submitFb() {
  const p0 = getPlant(fb.id);
  fb.reason = document.getElementById('fb-reason')?.value || fb.reason;
  const reason = fb.reason.trim();
  const ex = seasonOf(p0);
  fb.busy = true;
  render();
  let ai = null;
  if (reason && data.keys.gemini && online() && (await ensureModel())) {
    const r = await askJson(buildFeedbackPrompt({ plant: p0, sci: p0.sci, label: fb.label, status: fb.status, reason, stage: p0.stage, place: data.place }), data.keys.gemini, data.keys.geminiModel);
    if (r.text) ai = parseFeedback(r.text);
    else if (/ 404/.test(r.error || '')) data.keys.geminiModel = '';
  }
  let after = applyFeedback(p0, fb.kind, fb.label, { status: fb.status, reason, ai, extra: ex });
  const entry = after.seasonLog[fb.kind];
  if (fb.status === 'despues' && entry.days <= 120) {
    after = { ...after, tasks: [...(after.tasks || []).filter((t) => t.recheck !== fb.kind), { ...makeTask({ title: `¿Ya se puede? ${fb.label}`, detail: entry.queMirar || reason, due: entry.until, time: `${pad(data.settings.hour)}:${pad(data.settings.minute)}`, source: 'temporada' }), recheck: fb.kind }] };
  }
  data.plants = data.plants.map((x) => (x.id === p0.id ? after : x));
  persist();
  fb.busy = false;
  fb.result = { until: entry.until, resumen: entry.resumen, queMirar: entry.queMirar, ai: entry.ai, stage: ai?.etapa || '' };
  render();
}

async function startGuideFlow(id, evKind) {
  const p = getPlant(id);
  const ex = p && seasonOf(p);
  const ev = ex && eventsOf(ex).find((e) => e.kind === evKind);
  const gk = guideKindOf(evKind);
  if (!p || !ev || !gk) return;
  let guide = { ...GENERIC_GUIDES[gk], source: 'plantilla', confidence: null };
  if (data.keys.gemini && online() && (await ensureModel())) {
    toast('Armando la guía…');
    const r = await askJson(buildGuidePrompt({ kind: gk, plant: p, sci: p.sci, hints: ev.steps, place: data.place }), data.keys.gemini, data.keys.geminiModel);
    const g = r.text && parseGuide(r.text);
    if (g) guide = g;
    else if (/ 404/.test(r.error || '')) data.keys.geminiModel = '';
  }
  data.plants = data.plants.map((x) => (x.id === id ? startGuide(x, gk, ev.label, guide, `${pad(data.settings.hour)}:${pad(data.settings.minute)}`) : x));
  persist();
  toast(guide.source === 'Gemini' ? 'Guía armada por Gemini 🧭' : 'Guía lista (plantilla general) 🧭');
  render();
}

function eventLine(e, open) {
  return `<div class="ev"><b>${e.icon} ${esc(e.label)}</b> <span class="sub">${esc(monthsText(e.months))}</span>
    ${e.text ? `<div class="sub">${esc(e.text)}</div>` : ''}
    ${e.steps.length ? `<ol class="steps">${e.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>` : ''}</div>`;
}

function viewCalendar() {
  const start = thisMonth();
  const months = Array.from({ length: 6 }, (_, k) => ((start - 1 + k) % 12) + 1);
  const withData = data.plants.filter((p) => seasonOf(p)).length;
  const blocks = months
    .map((m, k) => {
      const items = eventsInMonth(data.plants, seasonOf, m, hiddenFn);
      const by = new Map();
      for (const { plant, event } of items) {
        if (!by.has(event.label)) by.set(event.label, { icon: event.icon, plants: [] });
        by.get(event.label).plants.push(plant);
      }
      return `<div class="card" style="padding: 14px; margin-bottom: 10px">
        <b>${MONTHS[m - 1][0].toUpperCase()}${MONTHS[m - 1].slice(1)}${k === 0 ? ' · este mes' : ''}</b>
        ${
          by.size
            ? [...by]
                .map(
                  ([label, v]) => `<div class="ev">${v.icon} ${esc(label)}:
                    ${v.plants.map((p) => `<a href="#/p/${p.id}">${esc(p.name)}</a>`).join(', ')}</div>`,
                )
                .join('')
            : '<div class="sub">Nada especial.</div>'
        }</div>`;
    })
    .join('');
  return `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1>Calendario</h1></div>
    ${
      withData === data.plants.length && withData
        ? ''
        : `<p class="hint" style="margin-top: 0">${
            data.keys.gemini
              ? 'Faltan datos de algunas plantas: se completan solas cuando Gemini responde.'
              : 'Para llenar el calendario cargá la clave de Gemini en Ajustes.'
          }</p>`
    }
    ${blocks}
    <p class="hint">Te aviso el día 1 de cada mes a las 10:00 con lo que toca. Guía de una IA para tu zona.</p>`;
}

/* ---------- sumar novedad ---------- */

const novPrompt = (p) =>
  nov.mode === 'convert'
    ? buildConvertPrompt({ plant: p, text: nov.pasted })
    : withChatRule(
        buildPrompt({
          plant: p, care: careOf(p), placement: placementOf(p.placement), place: data.place, climate: data.climate,
          text: nov.text, photoCount: nov.photos.length,
          zone: zoneOf(data.zones, p.zone) ? `${zoneOf(data.zones, p.zone).name} (${zoneOf(data.zones, p.zone).sun})` : '',
        }),
      );

function viewNovedad(p) {
  const head = `<div class="topbar">
      <button class="icon-btn" data-action="back" aria-label="Volver">←</button>
      <h1>Novedad · ${esc(p.name)}</h1></div>`;

  if (nov.step === 'form') {
    return `${head}
    <div class="card" style="padding: 16px">
      <label for="nov-text" style="margin-top: 0">¿Qué notaste?</label>
      <textarea id="nov-text" rows="4" maxlength="600" placeholder="Ej: le salieron manchas marrones en las hojas de abajo, hace 3 días">${esc(nov.text)}</textarea>
      <div class="thumbs" style="margin-top: 10px">${nov.photos
        .map((x, i) => `<span class="thumb"><img src="${x}" alt="" /><button type="button" class="x" data-action="nov-rm-photo" data-i="${i}" aria-label="Quitar foto">✕</button></span>`)
        .join('')}</div>
      ${nov.photos.length < MAX_PHOTOS ? `<button class="btn secondary block" style="margin-top: 10px" data-action="nov-add-photo">📷 Agregar foto (${nov.photos.length}/${MAX_PHOTOS})</button>` : ''}
      <input type="file" id="nov-photo-input" accept="image/*" hidden />
      ${nov.msg ? `<p class="status warn" style="margin-top: 10px">${esc(nov.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 12px" data-action="nov-build">Armar el pedido para Gemini</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="nov-paste">📋 Ya tengo la respuesta de Gemini: pegarla</button>
      <p class="hint">Sin claves: te preparo el texto con los datos de la planta, vos lo llevás a Gemini junto con las fotos y me traés la respuesta.</p>
    </div>`;
  }

  if (nov.step === 'paste') {
    return `${head}
    <div class="card" style="padding: 16px">
      <b>Pegá el paso a paso que te dio Gemini</b>
      <p class="sub" style="margin: 4px 0 10px">No hace falta volver a explicar el caso: ${hasGemini() ? 'lo convierto en tareas con aviso.' : 'te preparo un pedido corto para que Gemini lo convierta en tareas y me traés el resultado.'}</p>
      <textarea id="nov-raw" rows="10" placeholder="Pegá acá el texto completo">${esc(nov.raw)}</textarea>
      ${nov.msg ? `<p class="status warn" style="margin-top: 10px">${esc(nov.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 10px" data-action="nov-convert" ${nov.busy ? 'disabled' : ''}>${nov.busy ? 'Convirtiendo…' : 'Convertir en tareas'}</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="nov-edit">← Volver</button>
    </div>`;
  }

  if (nov.step === 'ask') {
    return `${head}
    <div class="card" style="padding: 16px">
      <b>1. Llevalo a Gemini</b>
      <p class="sub" style="margin: 4px 0 10px">Compartí las fotos y el pedido juntos (elegí Gemini en el menú), o copiá el pedido y adjuntá las fotos a mano.</p>
      <button class="btn block" data-action="nov-share">📤 Compartir fotos y pedido</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="nov-copy">📋 Copiar el pedido</button>
      <details style="margin-top: 10px"><summary class="sub">Ver el pedido</summary>
        <textarea rows="8" readonly>${esc(novPrompt(p))}</textarea></details>
    </div>
    <div class="card" style="padding: 16px; margin-top: 12px">
      <b>2. Traé la respuesta</b>
      <p class="sub" style="margin: 4px 0 10px">⚠️ Si Gemini te hace preguntas, respondelas primero en su chat. Cuando no le queden dudas te manda el bloque final: <b>ese</b> es el que se pega acá.</p>
      <textarea id="nov-raw" rows="6" placeholder="Pegá la respuesta de Gemini">${esc(nov.raw)}</textarea>
      ${nov.msg ? `<p class="status warn" style="margin-top: 10px">${esc(nov.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 10px" data-action="nov-read">Leer respuesta</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="nov-edit">← Cambiar lo que escribí</button>
    </div>`;
  }

  const r = nov.result;
  return `${head}
    <div class="card" style="padding: 16px">
      ${r.resumen ? `<p style="margin: 0 0 8px">${esc(r.resumen)}</p>` : ''}
      ${r.causa ? `<div><span class="sub">Causa probable</span><br /><b>${esc(r.causa)}</b></div>` : ''}
      <div style="margin-top: 8px"><span class="chip ${r.gravedad === 'seria' ? 'overdue' : r.gravedad === 'moderada' ? 'today' : 'ok'}">Gravedad ${esc(r.gravedad)}</span>
        <span class="chip soon">Confianza ${esc(r.confianza)}</span></div>
      ${r.dudas.length ? `<p class="status warn" style="margin-top: 8px">❓ Gemini quedó con dudas: ${r.dudas.map(esc).join(' · ')}. Si querés afinar el diagnóstico, respondelas en su chat y pegá acá el bloque nuevo.</p>` : ''}
      <p class="hint">Es una orientación de una IA, no un diagnóstico. Si se ve grave, consultá en un vivero.</p>
    </div>
    ${
      r.acciones.length
        ? `<h2>Tareas sugeridas</h2><p class="sub" style="margin: -4px 0 8px">Tildá las que quieras. Podés cambiar los días y la hora del aviso.</p>
    ${r.acciones
      .map(
        (a, i) => `<div class="card" style="padding: 14px; margin-bottom: 10px">
        <label class="check"><input type="checkbox" class="nov-chk" data-i="${i}" checked /> <b>${esc(a.titulo)}</b></label>
        ${a.detalle ? `<div class="sub" style="margin: 4px 0 8px">${esc(a.detalle)}</div>` : ''}
        ${a.repetir_cada_dias ? `<div class="sub">Se repite cada ${a.repetir_cada_dias} días${a.veces ? `, ${a.veces} veces` : ''}</div>` : ''}
        <div class="row" style="margin-top: 8px">
          <div><label class="sub">Dentro de (días)</label><input type="number" class="nov-days" data-i="${i}" min="0" max="365" value="${a.en_dias}" /></div>
        </div></div>`,
      )
      .join('')}`
        : '<p class="sub">Gemini no sugirió tareas.</p>'
    }
    ${
      r.acciones.length && (getPlant(nov.plantId)?.tasks || []).some((t) => t.source === 'novedad')
        ? `<label class="check" style="margin: 8px 0"><input type="checkbox" id="nov-replace" checked /> Reemplazar las ${(getPlant(nov.plantId).tasks || []).filter((t) => t.source === 'novedad').length} tareas pendientes de la novedad anterior por estas <span class="sub">(el diagnóstico cambió)</span></label>`
        : ''
    }
    ${nov.msg ? `<p class="status warn">${esc(nov.msg)}</p>` : ''}
    <button class="btn block" data-action="nov-save">${r.acciones.length ? 'Crear tareas y guardar' : 'Guardar en el historial'}</button>
    ${r.acciones.length ? '<button class="btn secondary block" style="margin-top: 8px" data-action="nov-save-only">Guardar solo en el historial</button>' : ''}
    <button class="btn secondary block" style="margin-top: 8px" data-action="nov-back-ask">← Pegar otra respuesta</button>`;
}

function syncNov() {
  const t = document.getElementById('nov-text');
  if (t) nov.text = t.value;
  const r = document.getElementById('nov-raw');
  if (r) nov.raw = r.value;
}

async function addNovPhoto() {
  syncNov();
  if (nov.photos.length >= MAX_PHOTOS) return;
  if (!isNative()) return document.getElementById('nov-photo-input')?.click();
  try {
    const ph = await Camera.getPhoto({
      quality: 80, width: 1024, resultType: CameraResultType.DataUrl, source: CameraSource.Prompt,
      promptLabelHeader: 'Foto de la planta', promptLabelPhoto: 'Elegir de la galería',
      promptLabelPicture: 'Sacar foto', promptLabelCancel: 'Cancelar',
    });
    if (ph.dataUrl) nov.photos.push(await shrink(ph.dataUrl, 900));
  } catch {
    return; // canceló
  }
  rerender();
}

async function saveNov(withTasks) {
  const p = getPlant(nov.plantId);
  if (!p) return;
  const r = nov.result;
  let picks = [];
  if (withTasks) {
    picks = r.acciones
      .map((a, i) => {
        if (!document.querySelector(`.nov-chk[data-i="${i}"]`)?.checked) return null;
        const days = Number(document.querySelector(`.nov-days[data-i="${i}"]`)?.value);
        return { ...a, en_dias: Number.isFinite(days) ? Math.max(0, Math.min(365, Math.round(days))) : a.en_dias };
      })
      .filter(Boolean);
  }
  const replace = withTasks && picks.length && document.getElementById('nov-replace')?.checked;
  const thumbs = await Promise.all(nov.photos.map((x) => shrink(x, 220)));
  const entry = {
    at: new Date().toISOString(), type: 'novedad', note: nov.text.trim() || 'Novedad con fotos',
    photos: thumbs, diagnosis: { resumen: r.resumen, causa: r.causa, confianza: r.confianza, gravedad: r.gravedad },
  };
  data.plants = data.plants.map((x) =>
    x.id === p.id
      ? { ...x, history: [entry, ...x.history].slice(0, 200), tasks: [...(x.tasks || []).filter((t) => !(replace && t.source === 'novedad')), ...tasksFromActions(picks)] }
      : x,
  );
  persist();
  nov = null;
  toast(picks.length ? `Guardado · ${picks.length} ${picks.length === 1 ? 'tarea creada' : 'tareas creadas'} 🔔` : 'Guardado en el historial');
  go(`/p/${p.id}`, true);
}

/* ---------- proyectos ---------- */

let pj = null; // asistente de "Nuevo proyecto"
const newPj = () => ({ updateId: null, photos: [], rescue: false, step: 'pick', templateId: null, bonsai: false, name: '', startDate: dateStr(), description: '', raw: '', plan: null, msg: '', busy: false });

function projectsListHtml() {
  const today = dateStr();
  const cards = data.projects
    .map((j) => {
      const pr = projectProgress(j, today);
      const due = (j.tasks || []).filter((t) => daysBetween(today, t.due) <= 0).length;
      const sub = j.done ? 'Terminado' : pr.notStarted ? 'Todavía no empezó' : `Día ${pr.day}${pr.total ? ` de ${pr.total}` : ''}`;
      return `<div class="card plant-card" data-action="open-pj" data-id="${j.id}">
        <div class="thumb">${j.log.find((l) => l.photo) ? `<img class="thumb" src="${j.log.find((l) => l.photo).photo}" alt="" />` : j.icon}</div>
        <div class="info"><div class="name">${esc(j.name)}</div><div class="sub">${esc(sub)}</div>
        ${due ? `<span class="chip today">${due} ${due === 1 ? 'tarea' : 'tareas'} para hoy</span>` : ''}</div></div>`;
    })
    .join('');
  return `<h2>Proyectos</h2>${cards || '<p class="sub" style="margin: -4px 0 8px">Germinar semillas, hacer un bonsái… con su cronología, avisos y diario con fotos.</p>'}
    <button class="btn secondary block" data-action="pj-new">+ Nuevo proyecto</button>`;
}

const hasGemini = () => !!data.keys.gemini;

function viewPjNew() {
  const head = `<div class="topbar"><button class="icon-btn" data-action="pj-back" aria-label="Volver">←</button><h1>Nuevo proyecto</h1></div>`;
  if (pj.step === 'pick') {
    return `${head}<p class="sub">¿Qué querés hacer?</p>
      ${TEMPLATES.map((t) => `<div class="card plant-card" data-action="pj-pick" data-id="${t.id}"><div class="thumb">${t.icon}</div><div class="info"><div class="name">${esc(t.name)}</div><div class="sub">${esc(t.desc)}</div></div></div>`).join('')}
      <div class="card plant-card" data-action="pj-pick" data-id="rescate"><div class="thumb">🩺</div><div class="info"><div class="name">Rescatar una planta</div><div class="sub">Le sacás fotos y la IA identifica el problema y arma un plan de recuperación.</div></div></div>
      <div class="card plant-card" data-action="pj-paste-start"><div class="thumb">📋</div><div class="info"><div class="name">Ya tengo el plan de Gemini</div><div class="sub">Pegás el texto que te dio (el bloque con las etapas), le sumás fotos y se crean los avisos. Sin internet.</div></div></div>
      <div class="card plant-card" data-action="pj-pick" data-id="custom"><div class="thumb">✨</div><div class="info"><div class="name">Otro proyecto, a medida</div><div class="sub">Me contás qué querés hacer y armo el plan con Gemini.</div></div></div>`;
  }
  if (pj.step === 'form') {
    const t = templateById(pj.templateId);
    return `${head}<div class="card" style="padding: 16px">
      ${pj.updateId ? `<b>${esc(pj.name)}</b><p class="sub" style="margin: 4px 0 0">Contale a Gemini qué cambió o qué descubriste. Arma un plan nuevo desde hoy, conserva tu diario y reemplaza los avisos pendientes por los que elijas.</p>` : `<label for="pj-name" style="margin-top: 0">Nombre</label>
      <input id="pj-name" maxlength="60" value="${esc(pj.name)}" placeholder="Ej: Perales de semilla" />
      <label for="pj-start">Fecha de inicio</label>
      <input id="pj-start" type="date" value="${esc(pj.startDate)}" />
      <p class="hint">Puede ser una fecha pasada si ya empezaste: voy a saltear lo que ya quedó atrás.</p>`}
      ${t ? t.options.map((o) => `<label class="check" style="margin-top: 10px"><input type="checkbox" id="pj-bonsai" ${pj.bonsai ? 'checked' : ''} /> ${esc(o.label)}</label>`).join('') : `
        <label for="pj-desc">${pj.updateId ? '¿Qué cambió o qué sabés ahora?' : pj.rescue ? '¿Qué le pasa a la planta?' : '¿Qué querés hacer y cómo?'}</label>
        <textarea id="pj-desc" rows="6" maxlength="3000" placeholder="${pj.rescue ? 'Ej: se le caen las hojas de abajo y el tallo está blando. La riego cada 3 días…' : 'Ej: dos semillas de palta, una para bonsái y otra con alambre. Las pongo en agua con palillos…'}">${esc(pj.description)}</textarea>
        <div class="thumbs" style="margin-top: 10px">${pj.photos.map((x, i) => `<span class="thumb"><img src="${x}" alt="" /><button type="button" class="x" data-action="pj-ph-rm" data-i="${i}" aria-label="Quitar foto">✕</button></span>`).join('')}</div>
        ${pj.photos.length < 3 ? `<button class="btn secondary block" style="margin-top: 10px" data-action="pj-ph-add">📷 Agregar foto (${pj.photos.length}/3)</button>` : ''}
        <input type="file" id="pj-photos-input" accept="image/*" hidden />
        <p class="hint">${pj.rescue ? 'Las fotos ayudan mucho: sacá la planta entera y de cerca las hojas o el tallo afectados. ' : 'Sumá fotos de lo que viste o querés replicar. '}${hasGemini() ? 'Si las usás, se envían a Google (Gemini): te aviso antes de mandarlas.' : 'Sin clave, las compartís vos con Gemini.'}</p>
        <p class="hint">Podés pegar el método que encontraste. ${hasGemini() ? 'Gemini arma el plan con fechas.' : 'Sin clave de Gemini te preparo un pedido para llevar a Gemini y traer la respuesta.'}</p>`}
      ${pj.msg ? `<p class="status warn" style="margin-top: 10px">${esc(pj.msg)}</p>` : ''}
      ${pj.failed && !pj.busy ? '<button class="btn secondary block" style="margin-top: 10px" data-action="pj-manual">📋 Seguir a mano: copiar el pedido y pegar la respuesta de Gemini</button>' : ''}
      <button class="btn block" style="margin-top: 12px" data-action="pj-plan" ${pj.busy ? 'disabled' : ''}>${pj.busy ? 'Armando el plan… (hasta 2 min)' : t ? 'Ver el plan' : hasGemini() ? (pj.updateId ? 'Armar el plan nuevo con Gemini' : 'Armar el plan con Gemini') : 'Armar el pedido'}</button>
    </div>`;
  }
  if (pj.step === 'paste') {
    return `${head}<div class="card" style="padding: 16px">
      <label for="pj-name" style="margin-top: 0">Nombre</label>
      <input id="pj-name" maxlength="60" value="${esc(pj.name)}" placeholder="Ej: Esquejes de santa rita" />
      <label for="pj-start">Fecha de inicio</label>
      <input id="pj-start" type="date" value="${esc(pj.startDate)}" />
      <p class="hint">El día 0 del plan. Si ya empezaste, poné la fecha real: se saltea lo que ya pasó.</p>
      <label for="pj-raw">Texto del plan</label>
      <textarea id="pj-raw" rows="8" placeholder="Pegá acá la respuesta de Gemini (el bloque con { ... })">${esc(pj.raw)}</textarea>
      <div class="thumbs" style="margin-top: 10px">${pj.photos.map((x, i) => `<span class="thumb"><img src="${x}" alt="" /><button type="button" class="x" data-action="pj-ph-rm" data-i="${i}" aria-label="Quitar foto">✕</button></span>`).join('')}</div>
      ${pj.photos.length < 3 ? `<button class="btn secondary block" style="margin-top: 10px" data-action="pj-ph-add">📷 Agregar foto del estado inicial (${pj.photos.length}/3)</button>` : ''}
      <input type="file" id="pj-photos-input" accept="image/*" hidden />
      <p class="hint">Las fotos quedan en el diario del proyecto como "Estado inicial". Después podés sumar más desde cada tarea o desde el diario.</p>
      ${pj.msg ? `<p class="status warn" style="margin-top: 10px">${esc(pj.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 12px" data-action="pj-read">Leer el plan</button></div>`;
  }
  if (pj.step === 'ask') {
    return `${head}<div class="card" style="padding: 16px">
      <b>1. Llevalo a Gemini</b>
      ${pj.photos.length ? '<button class="btn block" style="margin-top: 10px" data-action="pj-share">📤 Compartir fotos y pedido</button>' : ''}
      <button class="btn ${pj.photos.length ? 'secondary ' : ''}block" style="margin-top: 10px" data-action="pj-copy">📋 Copiar el pedido</button>
      <details style="margin-top: 10px"><summary class="sub">Ver el pedido</summary><textarea rows="8" readonly>${esc(pjPrompt(true))}</textarea></details></div>
      <div class="card" style="padding: 16px; margin-top: 12px"><b>2. Traé la respuesta</b>
      <p class="sub" style="margin: 4px 0 10px">⚠️ Si Gemini te hace preguntas, respondelas primero en su chat. Cuando no le queden dudas te manda el bloque final: <b>ese</b> es el que se pega acá.</p>
      <textarea id="pj-raw" rows="6" placeholder="Pegá la respuesta de Gemini">${esc(pj.raw)}</textarea>
      ${pj.msg ? `<p class="status warn" style="margin-top: 10px">${esc(pj.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 10px" data-action="pj-read">Leer respuesta</button>
      <button class="btn secondary block" style="margin-top: 8px" data-action="pj-edit">← Cambiar lo que escribí</button></div>`;
  }
  // review
  const plan = pj.plan;
  const today = dateStr();
  const t = templateById(pj.templateId);
  const srcText = plan.source === 'Gemini' ? `armado por Gemini (seguridad ${plan.confidence})` : plan.source === 'Claude' ? `armado por Claude con lo que contaste (seguridad ${plan.confidence}); no es una consulta a Gemini` : 'plantilla general de la app, no una consulta a una IA';
  return `${head}<div class="card" style="padding: 16px">
      <b>${esc(pj.name)}</b> <span class="sub">· ${esc(srcText)}</span>
      ${plan.diagnostico ? `<p style="margin: 8px 0 0">🩺 <b>${esc(plan.diagnostico)}</b></p>` : ''}
      ${plan.resumen ? `<p style="margin: 8px 0 0">${esc(plan.resumen)}</p>` : ''}
      ${plan.materiales.length ? `<p class="sub" style="margin: 8px 0 0">Necesitás: ${plan.materiales.map(esc).join(' · ')}</p>` : ''}
      ${plan.consejos.length ? `<ul class="notes">${plan.consejos.map((c) => `<li>🌱 ${esc(c)}</li>`).join('')}</ul>` : ''}
      ${plan.alertas.length ? `<ul class="notes">${plan.alertas.map((c) => `<li>⚠️ ${esc(c)}</li>`).join('')}</ul>` : ''}
      <p class="hint">${t ? 'Es un plan general: ajustalo a tu caso.' : 'Es una orientación de una IA; verificá lo importante.'}</p></div>
    <h2>Avisos</h2><p class="sub" style="margin: -4px 0 8px">Tildá las etapas de las que querés que te avise. Las que ya pasaron quedan sin tildar.</p>
    ${plan.etapas
      .map((e, i) => {
        const st = stageState(e, pj.startDate, today);
        const tk = stageTask(e, pj.startDate, today);
        const when = tk ? `Aviso: ${fmtDate(tk.due)}` : 'Ya pasó';
        return `<div class="card" style="padding: 14px; margin-bottom: 10px">
          <label class="check"><input type="checkbox" class="pj-chk" data-i="${i}" ${tk && st !== 'pasada' ? 'checked' : ''} ${tk ? '' : 'disabled'} /> <b>${esc(e.titulo)}</b></label>
          <div class="sub" style="margin: 4px 0">Día ${e.dia}${e.cada ? ` · cada ${e.cada} días${e.veces ? `, ${e.veces} veces` : ''}` : ''} · ${esc(when)}</div>
          ${e.cada ? `<div class="sub" style="margin-top: 6px">Repetir cada <input type="number" class="pj-every" data-i="${i}" min="1" max="365" value="${e.cada}" style="width: 64px; display: inline-block" /> días</div>` : ''}
          <div class="sub">${esc(e.detalle)}</div></div>`;
      })
      .join('')}
    <p class="hint">Los avisos salen a la hora general (${esc(gTime())}, se cambia en Ajustes). Después podés darle una hora propia a cada tarea.</p>
    ${pj.updateId ? '<p class="hint">Al guardar, los avisos pendientes de este proyecto se reemplazan por los que tildaste.</p>' : ''}
    <button class="btn block" style="margin-top: 12px" data-action="pj-create">${pj.updateId ? 'Guardar el plan actualizado' : 'Crear proyecto'}</button>
    <button class="btn secondary block" style="margin-top: 8px" data-action="pj-edit">← Volver</button>`;
}

function timeEditHtml(holderId, t) {
  const eff = taskTime(t, gTime());
  return `<details style="margin-top: 6px"><summary class="sub">⏰ Hora del aviso: ${esc(eff)}${t.timeCustom ? ' (propia)' : ' (general)'}${t.time2 ? ` y ${esc(t.time2)}` : ''}</summary>
      <div class="row" style="margin-top: 6px">
        <div><label class="sub">Hora</label><input type="time" class="t-time" data-id="${holderId}" data-tid="${t.id}" value="${esc(eff)}" /></div>
        <div><label class="sub">Segunda hora (opcional)</label><input type="time" class="t-time2" data-id="${holderId}" data-tid="${t.id}" value="${esc(t.time2 || '')}" /></div>
      </div>
      <button class="btn secondary block" style="margin-top: 6px" data-action="task-time-reset" data-id="${holderId}" data-tid="${t.id}">Usar la hora general</button></details>`;
}

function patchTask(id, tid, patch) {
  const upd = (x) => (x.id === id ? { ...x, tasks: (x.tasks || []).map((k) => (k.id === tid ? { ...k, ...patch } : k)) } : x);
  data.plants = data.plants.map(upd);
  data.projects = data.projects.map(upd);
  persist();
}

/** manual=true: el pedido que se lleva a mano al chat de Gemini (ahí puede preguntar antes de responder). */
function pjPrompt(manual = false) {
  const base =
    pj.updateId && getProject(pj.updateId)
      ? buildRevisionPrompt({ project: getProject(pj.updateId), news: pj.description, place: data.place, photoCount: pj.photos.length })
      : buildPlanPrompt({ name: pj.name || 'Mi proyecto', description: pj.description, startDate: pj.startDate, place: data.place, climate: data.climate, photoCount: pj.photos.length, rescue: pj.rescue });
  return manual ? withChatRule(base) : base;
}

function syncPj() {
  if (!pj) return;
  const v = (id) => document.getElementById(id);
  if (v('pj-name')) pj.name = v('pj-name').value;
  if (v('pj-start') && v('pj-start').value) pj.startDate = v('pj-start').value;
  if (v('pj-desc')) pj.description = v('pj-desc').value;
  if (v('pj-bonsai')) pj.bonsai = v('pj-bonsai').checked;
  if (v('pj-raw')) pj.raw = v('pj-raw').value;
}

async function pjMakePlan() {
  syncPj();
  if (!pj.updateId && !pj.name.trim()) return ((pj.msg = 'Ponele un nombre al proyecto.'), render());
  if (!pj.startDate) return ((pj.msg = 'Elegí la fecha de inicio.'), render());
  pj.msg = '';
  const t = templateById(pj.templateId);
  if (t) {
    pj.plan = { ...t.build({ bonsai: pj.bonsai }), source: 'plantilla', confidence: null };
    pj.step = 'review';
    return render();
  }
  if (!pj.description.trim() && !pj.photos.length) return ((pj.msg = pj.rescue ? 'Contame qué le pasa o sumá una foto.' : 'Contame qué querés hacer.'), render());
  if (!hasGemini()) {
    pj.step = 'ask';
    return render();
  }
  if (!online()) return ((pj.msg = 'Necesito internet para consultar a Gemini.'), render());
  if (pj.photos.length && !pj.consent && !confirm(`Voy a enviar ${pj.photos.length} ${pj.photos.length === 1 ? 'foto' : 'fotos'} a Google (Gemini) para analizarlas.\n\nEn el plan gratuito, Google puede usar el contenido para mejorar sus productos y puede ser revisado por personas. No mando tu nombre ni tu ubicación exacta.\n\n¿Enviar?`)) return;
  pj.busy = true;
  pj.failed = false;
  render();
  let keyErr = null;
  if (!data.keys.geminiModel) {
    let tk = await testGeminiKey(data.keys.gemini);
    if (!tk.ok && (tk.status === 0 || tk.status >= 500)) {
      await new Promise((res) => setTimeout(res, 2500));
      tk = await testGeminiKey(data.keys.gemini);
    }
    if (tk.ok) data.keys.geminiModel = tk.model;
    else keyErr = tk;
  }
  const r = data.keys.geminiModel
    ? await askJson(pjPrompt(), data.keys.gemini, data.keys.geminiModel, pj.photos)
    : { error: `No pude validar la clave de Gemini${keyErr ? ` (${keyErr.status ? `error ${keyErr.status}` : 'sin conexión'}${keyErr.msg ? `: ${keyErr.msg}` : ''})` : ''}.` };
  pj.busy = false;
  if (r.error) {
    if (/ 404/.test(r.error)) data.keys.geminiModel = '';
    pj.msg = r.error;
    pj.failed = true;
    return render();
  }
  const pr = parsePlan(r.text);
  if (!pr.ok) {
    pj.msg = pr.error;
    pj.failed = true;
    return render();
  }
  pj.plan = pr.plan;
  pj.step = 'review';
  render();
}

async function pjCreate() {
  const time = gTime();
  const today = dateStr();
  const tasks = [];
  document.querySelectorAll('.pj-chk').forEach((c) => {
    if (!c.checked) return;
    const i = Number(c.dataset.i);
    let e = pj.plan.etapas[i];
    const ev = Number(document.querySelector(`.pj-every[data-i="${i}"]`)?.value);
    if (e.cada && Number.isFinite(ev) && ev >= 1 && ev !== e.cada) {
      const span = e.veces ? e.cada * (e.veces - 1) : null;
      e = { ...e, cada: Math.round(ev), veces: span === null ? null : Math.max(1, Math.round(span / ev) + 1) };
      pj.plan.etapas[i] = e;
    }
    const tk = stageTask(e, pj.startDate, today, time);
    if (tk) tasks.push(tk);
  });
  if (pj.updateId && getProject(pj.updateId)) {
    const id = pj.updateId;
    const old = getProject(id);
    let upd = applyRevision(old, pj.plan, tasks, today);
    for (const ph of pj.photoLogged ? [] : pj.photos) upd = addLog(upd, { type: 'nota', text: 'Foto para actualizar el plan', photo: await shrink(ph, 640) });
    data.projects = data.projects.map((x) => (x.id === id ? upd : x));
    persist();
    pj = null;
    toast(tasks.length ? `Plan actualizado · ${tasks.length} ${tasks.length === 1 ? 'aviso' : 'avisos'} 🔔` : 'Plan actualizado');
    return go(`/proyecto/${id}`, true);
  }
  const t = templateById(pj.templateId);
  const proj0 = createProject({ name: pj.name, templateId: pj.templateId, description: pj.description, startDate: pj.startDate, plan: pj.plan, icon: t?.icon || (pj.rescue ? '🩺' : '🌱'), tasks });
  let proj = proj0;
  for (const ph of pj.photos) proj = addLog(proj, { type: 'nota', text: 'Estado inicial', photo: await shrink(ph, 640) });
  data.projects = [...data.projects, proj];
  persist();
  pj = null;
  toast(tasks.length ? `Proyecto creado · ${tasks.length} ${tasks.length === 1 ? 'aviso' : 'avisos'} 🔔` : 'Proyecto creado');
  go(`/proyecto/${proj.id}`, true);
}

let pjPhoto = null; // foto del diario en preparación (data URL)

async function addPjWizardPhoto() {
  if (pj.photos.length >= 3) return;
  if (!isNative()) return document.getElementById('pj-photos-input')?.click();
  try {
    const ph = await Camera.getPhoto({
      quality: 80, width: 1024, resultType: CameraResultType.DataUrl, source: CameraSource.Prompt,
      promptLabelHeader: 'Foto', promptLabelPhoto: 'Elegir de la galería', promptLabelPicture: 'Sacar foto', promptLabelCancel: 'Cancelar',
    });
    if (ph.dataUrl) pj.photos.push(await shrink(ph.dataUrl, 900));
  } catch {
    return;
  }
  rerender();
}

function viewProject(j) {
  const today = dateStr();
  const pr = projectProgress(j, today);
  const photos = j.log.filter((l) => l.photo);
  const first = photos[photos.length - 1];
  const last = photos[0];
  const tasks = [...(j.tasks || [])].sort((a, b) => a.due.localeCompare(b.due));
  const src = j.plan.source === 'Gemini' ? `armado por Gemini (seguridad ${j.plan.confidence})` : j.plan.source === 'Claude' ? `armado por Claude con lo que contaste (seguridad ${j.plan.confidence})` : 'plantilla general de la app';
  return `<div class="topbar"><button class="icon-btn" data-action="back" aria-label="Volver">←</button><h1>${esc(j.icon)} ${esc(j.name)}</h1></div>
    <div class="card" style="padding: 16px">
      <b>${j.done ? 'Proyecto terminado' : pr.notStarted ? `Empieza el ${esc(fmtDate(j.startDate))}` : `Día ${pr.day}${pr.total ? ` de ${pr.total}` : ''}`}</b>
      ${pr.total ? `<div class="bar" style="height: 8px; border-radius: 4px; background: rgba(127,127,127,.25); margin: 8px 0"><div style="height: 100%; width: ${pr.pct}%; border-radius: 4px; background: var(--accent, #2e7d32)"></div></div>` : ''}
      <div class="sub">Desde el ${esc(fmtDate(j.startDate))} · plan: ${esc(src)}${(j.revisions || []).length ? ` · actualizado ${(j.revisions || []).length} ${(j.revisions || []).length === 1 ? 'vez' : 'veces'}, la última el ${esc(fmtDate(j.revisions[0].at.slice(0, 10)))}` : ''}</div>
      ${j.plan.diagnostico ? `<p style="margin: 8px 0 0">🩺 <b>${esc(j.plan.diagnostico)}</b></p>` : ''}
      ${j.plan.resumen ? `<p style="margin: 8px 0 0">${esc(j.plan.resumen)}</p>` : ''}
      <details style="margin-top: 8px"><summary class="sub">Materiales, consejos y alertas</summary>
        ${j.plan.materiales.length ? `<p class="sub">Necesitás: ${j.plan.materiales.map(esc).join(' · ')}</p>` : ''}
        <ul class="notes">${j.plan.consejos.map((c) => `<li>🌱 ${esc(c)}</li>`).join('')}${j.plan.alertas.map((c) => `<li>⚠️ ${esc(c)}</li>`).join('')}</ul></details>
    </div>
    <h2>Tareas pendientes</h2>
    ${
      tasks.length
        ? tasks
            .map((t) => {
              const late = daysBetween(today, t.due) < 0;
              return `<div class="card" style="padding: 14px; margin-bottom: 10px">
              <b>${esc(t.title)}</b> <span class="chip ${late ? 'overdue' : daysBetween(today, t.due) === 0 ? 'today' : 'soon'}">${late ? 'Atrasada' : daysBetween(today, t.due) === 0 ? 'Hoy' : esc(fmtDate(t.due))}</span>
              ${t.detail ? `<div class="sub" style="margin: 4px 0 8px">${esc(t.detail)}</div>` : ''}
              ${timeEditHtml(j.id, t)}
              <div class="row" style="margin-top: 8px"><button class="btn secondary" data-action="task-done" data-id="${j.id}" data-tid="${t.id}">✓ Hecha</button>
              <button class="btn secondary" data-action="pj-task-photo" data-id="${j.id}" data-tid="${t.id}">📷 Foto</button>
              <button class="btn secondary" data-action="task-del" data-id="${j.id}" data-tid="${t.id}" aria-label="Borrar tarea">🗑</button></div></div>`;
            })
            .join('')
        : '<p class="sub">No hay tareas con aviso.</p>'
    }
    <input type="file" id="pj-task-photo-input" accept="image/*" hidden />
    <h2>Cronología del plan</h2>
    <div class="card" style="padding: 14px">${j.plan.etapas
      .map((e) => {
        const st = stageState(e, j.startDate, today);
        const mark = st === 'pasada' ? '✅' : st === 'en curso' ? '▶️' : '⏳';
        return `<div style="margin-bottom: 8px">${mark} <b>${esc(e.titulo)}</b> <span class="sub">· día ${e.dia}${e.cada ? `–${stageEnd(e)}` : ''} (${esc(fmtDate(addDays(j.startDate, e.dia)))})</span></div>`;
      })
      .join('')}</div>
    <h2>Diario</h2>
    ${first && last && first !== last ? `<div class="card" style="padding: 14px"><b>Primera foto vs. última</b><div class="row" style="margin-top: 8px"><div><img src="${first.photo}" alt="" style="width: 100%; border-radius: 8px" /><div class="sub">${esc(fmtDate(first.at.slice(0, 10)))}</div></div><div><img src="${last.photo}" alt="" style="width: 100%; border-radius: 8px" /><div class="sub">${esc(fmtDate(last.at.slice(0, 10)))}</div></div></div></div>` : ''}
    <div class="card" style="padding: 14px; margin-top: 10px">
      <textarea id="pj-note" rows="2" maxlength="400" placeholder="¿Cómo va? Ej: salió una raicita de 1 cm"></textarea>
      ${pjPhoto ? `<div class="thumbs" style="margin-top: 8px"><span class="thumb"><img src="${pjPhoto}" alt="" /><button type="button" class="x" data-action="pj-rm-photo" aria-label="Quitar foto">✕</button></span></div>` : ''}
      <input type="file" id="pj-photo-input" accept="image/*" hidden />
      <div class="row" style="margin-top: 8px"><button class="btn secondary" data-action="pj-add-photo">📷 Foto</button><button class="btn" data-action="pj-log" data-id="${j.id}">Agregar al diario</button></div>
    </div>
    ${j.log.length ? j.log.map((l) => `<div class="card" style="padding: 12px; margin-top: 8px">${l.photo ? `<img src="${l.photo}" alt="" style="width: 100%; border-radius: 8px; margin-bottom: 6px" />` : ''}<div>${esc(l.text || '')}</div><div class="sub">${esc(fmtWhen(l.at))}</div></div>`).join('') : ''}
    <div class="stack" style="margin-top: 16px">
      <button class="btn block" data-action="pj-update" data-id="${j.id}">🔄 Actualizar el plan con novedades</button>
      <button class="btn secondary block" data-action="pj-finish" data-id="${j.id}">${j.done ? 'Reabrir proyecto' : 'Marcar como terminado'}</button>
      <button class="btn secondary block" data-action="pj-copy-proj" data-id="${j.id}">Usar como base de un proyecto nuevo</button>
      <button class="btn danger block" data-action="pj-delete" data-id="${j.id}">Eliminar proyecto</button></div>`;
}

async function addPjPhoto() {
  syncPjNote();
  if (!isNative()) return document.getElementById('pj-photo-input')?.click();
  try {
    const ph = await Camera.getPhoto({
      quality: 80, width: 1024, resultType: CameraResultType.DataUrl, source: CameraSource.Prompt,
      promptLabelHeader: 'Foto del proyecto', promptLabelPhoto: 'Elegir de la galería',
      promptLabelPicture: 'Sacar foto', promptLabelCancel: 'Cancelar',
    });
    if (ph.dataUrl) pjPhoto = await shrink(ph.dataUrl, 640);
  } catch {
    return;
  }
  rerender();
}

/** Foto desde una tarea del proyecto: queda en el diario, con el nombre de la tarea. No la marca como hecha. */
let taskPhotoTarget = null;
async function saveTaskPhoto(id, tid, bigUrl) {
  const j = getProject(id);
  const t = (j?.tasks || []).find((k) => k.id === tid);
  if (!j) return;
  const dataUrl = await shrink(bigUrl, 640);
  data.projects = data.projects.map((x) => (x.id === id ? addLog(x, { type: 'nota', text: `📷 ${t ? t.title : 'Foto del proyecto'}`, photo: dataUrl }) : x));
  persist({ resched: false });
  toast('Foto guardada en el diario 📷');
  rerender();
  // La foto trae información: ofrecer que se mire y que el plan se ajuste (o se confirme).
  const ask = hasGemini()
    ? `Foto guardada.\n\n¿Querés que Gemini la mire y te diga si el plan sigue bien o si conviene ajustar las tareas que faltan?\n\nSe envía la foto y los datos del proyecto a Google (Gemini). En el plan gratuito, Google puede usar el contenido para mejorar sus productos y puede ser revisado por personas. No mando tu nombre ni tu ubicación exacta.\n\nAntes de cambiar nada vas a ver la propuesta.`
    : 'Foto guardada.\n\n¿Querés revisar con Gemini si el plan sigue bien o hay que ajustar algo? Te preparo el pedido para llevarlo con la foto.';
  if (!confirm(ask)) return;
  pj = newPj();
  pj.updateId = id;
  pj.step = 'form';
  pj.name = j.name;
  pj.rescue = j.icon === '🩺';
  pj.startDate = dateStr();
  pj.photos = [bigUrl];
  pj.photoLogged = true;
  pj.consent = hasGemini();
  pj.description = `Saqué esta foto al hacer la tarea "${t ? t.title : 'del proyecto'}". Mirá cómo viene y decime si el plan sigue igual o si hay que ajustar las tareas que faltan (cambiar fechas, sumar o sacar pasos).`;
  go('/proyecto/nuevo');
  if (hasGemini()) pjMakePlan();
}

async function addTaskPhoto(id, tid) {
  taskPhotoTarget = { id, tid };
  if (!isNative()) return document.getElementById('pj-task-photo-input')?.click();
  try {
    const ph = await Camera.getPhoto({
      quality: 80, width: 1024, resultType: CameraResultType.DataUrl, source: CameraSource.Prompt,
      promptLabelHeader: 'Foto del proyecto', promptLabelPhoto: 'Elegir de la galería',
      promptLabelPicture: 'Sacar foto', promptLabelCancel: 'Cancelar',
    });
    if (ph.dataUrl) await saveTaskPhoto(id, tid, await shrink(ph.dataUrl, 900));
  } catch {
    /* cancelado */
  }
}

let pjNote = '';
function syncPjNote() {
  const n = document.getElementById('pj-note');
  if (n) pjNote = n.value;
}

/* ---------- novedad general (varias plantas a la vez) ---------- */

let gn = null; // { text, date, kinds, ids, ai, step, result, msg, busy }
const newGn = () => ({ text: '', date: dateStr(), kinds: [], ids: data.plants.map((p) => p.id), ai: hasGemini(), step: 'form', result: null, msg: '', busy: false });

function syncGn() {
  if (!gn) return;
  const t = document.getElementById('gn-text');
  if (t) gn.text = t.value;
  const d = document.getElementById('gn-date');
  if (d && d.value) gn.date = d.value;
  const a = document.getElementById('gn-ai');
  if (a) gn.ai = a.checked;
  if (document.querySelector('.gn-chk')) gn.ids = [...document.querySelectorAll('.gn-chk')].filter((c) => c.checked).map((c) => c.dataset.id);
}

function viewGeneral() {
  const head = `<div class="topbar"><button class="icon-btn" data-action="gn-back" aria-label="Volver">←</button><h1>Novedad general</h1></div>`;
  if (gn.step === 'result') {
    const r = gn.result;
    return `${head}
      <div class="card" style="padding: 16px">
        <b>Lo que anoté</b>
        <p class="sub" style="margin: 4px 0 0">Quedó en el historial de ${gn.ids.length} ${gn.ids.length === 1 ? 'planta' : 'plantas'}.</p>
        ${r ? `<p style="margin: 10px 0 0"><b>Gemini:</b> ${esc(r.resumen)}</p>${r.general ? `<p class="sub" style="margin: 6px 0 0">${esc(r.general)}</p>` : ''}` : ''}
      </div>
      ${
        r
          ? r.plantas
              .map((pr) => {
                const pl = getPlant(pr.id);
                if (!pl) return '';
                return `<div class="card" style="padding: 14px; margin-top: 10px"><b>${esc(pl.name)}</b>
                  ${pr.evaluacion ? `<div class="sub" style="margin: 4px 0">${esc(pr.evaluacion)}</div>` : ''}
                  ${pr.alerta ? `<p class="status warn" style="margin: 6px 0">⚠️ ${esc(pr.alerta)}</p>` : ''}
                  ${pr.tareas
                    .map((a, i) => `<label class="check" style="margin-top: 6px"><input type="checkbox" class="gn-task" data-id="${pr.id}" data-i="${i}" checked /> <span><b>${esc(a.titulo)}</b>${a.en_dias ? ` <span class="sub">(en ${a.en_dias} d)</span>` : ''}${a.repetir_cada_dias ? ` <span class="sub">· cada ${a.repetir_cada_dias} d${a.veces ? `, ${a.veces} veces` : ''}</span>` : ''}<span class="sub" style="display: block">${esc(a.detalle)}</span></span></label>`)
                    .join('')}
                  ${pr.tareas.length ? '' : '<div class="sub">Sin cambios sugeridos.</div>'}</div>`;
              })
              .join('')
          : ''
      }
      ${gn.msg ? `<p class="status warn" style="margin-top: 10px">${esc(gn.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 12px" data-action="gn-tasks">${r && r.plantas.some((x) => x.tareas.length) ? 'Crear las tareas tildadas' : 'Listo'}</button>`;
  }
  return `${head}
    <div class="card" style="padding: 16px">
      <label style="margin-top: 0">¿Qué hiciste?</label>
      <div class="chips-row" style="display: flex; flex-wrap: wrap; gap: 6px">${KINDS.map((k) => `<button type="button" class="chip ${gn.kinds.includes(k.id) ? 'ok' : 'soon'}" style="border: 0; font: inherit; cursor: pointer" data-action="gn-kind" data-k="${k.id}">${k.icon} ${esc(k.label)}</button>`).join('')}</div>
      <label for="gn-text">Contá qué pasó</label>
      <textarea id="gn-text" rows="3" maxlength="500" placeholder="Ej: las regué con té de banana (menos las suculentas)">${esc(gn.text)}</textarea>
      <label for="gn-date">¿Cuándo?</label>
      <div class="row"><button type="button" class="btn secondary" data-action="gn-day" data-d="0">Hoy</button><button type="button" class="btn secondary" data-action="gn-day" data-d="1">Ayer</button>
        <input type="date" id="gn-date" value="${esc(gn.date)}" max="${esc(dateStr())}" /></div>
      <div class="row" style="margin-top: 14px; align-items: center"><b style="flex: 1">¿A qué plantas?</b>
        <button type="button" class="btn secondary" style="flex: none" data-action="gn-all">Todas</button><button type="button" class="btn secondary" style="flex: none" data-action="gn-none">Ninguna</button></div>
      ${data.plants.map((p) => `<label class="check" style="margin-top: 6px"><input type="checkbox" class="gn-chk" data-id="${p.id}" ${gn.ids.includes(p.id) ? 'checked' : ''} /> ${esc(p.name)} <span class="sub">${esc(p.species || '')}</span></label>`).join('')}
      ${
        hasGemini()
          ? `<label class="check" style="margin-top: 14px"><input type="checkbox" id="gn-ai" ${gn.ai ? 'checked' : ''} /> Que Gemini evalúe si conviene cambiar algo <span class="sub">(manda el texto y los nombres de las plantas elegidas, nunca fotos)</span></label>`
          : '<p class="hint">Sin clave de Gemini solo se anota en el historial y se actualiza lo que corresponda (riego, abono…).</p>'
      }
      ${gn.msg ? `<p class="status warn" style="margin-top: 10px">${esc(gn.msg)}</p>` : ''}
      <button class="btn block" style="margin-top: 12px" data-action="gn-save" ${gn.busy ? 'disabled' : ''}>${gn.busy ? 'Anotando y consultando…' : 'Guardar'}</button>
    </div>`;
}

async function saveGeneral() {
  syncGn();
  if (!gn.ids.length) return ((gn.msg = 'Tildá al menos una planta.'), render());
  if (!gn.kinds.length && !gn.text.trim()) return ((gn.msg = 'Elegí qué hiciste o contá qué pasó.'), render());
  gn.msg = '';
  const ids = [...gn.ids];
  data.plants = applyGeneral(data.plants, { ids, text: gn.text, date: gn.date, kinds: gn.kinds }, (p) => seasonOf(p));
  persist();
  let result = null;
  if (gn.ai && hasGemini() && online() && (await ensureModel())) {
    gn.busy = true;
    render();
    const pls = ids.map((id) => getPlant(id)).filter(Boolean).map((p) => ({
      id: p.id, name: p.name, sci: p.sci, placementLabel: placementOf(p.placement).label, everyDays: p.everyDays, lastWatered: p.lastWatered, stage: p.stage,
      pending: (p.tasks || []).map((t) => t.title).slice(0, 4),
    }));
    const r = await askJson(buildGeneralPrompt({ text: gn.text, date: gn.date, kinds: gn.kinds, plants: pls, place: data.place, climate: data.climate }), data.keys.gemini, data.keys.geminiModel);
    gn.busy = false;
    result = r.text ? parseGeneral(r.text, ids) : null;
    if (!result) gn.msg = r.error || 'Gemini no devolvió algo que pueda leer. Lo anotado quedó guardado igual.';
    if (/ 404/.test(r.error || '')) data.keys.geminiModel = '';
  }
  gn.result = result;
  gn.step = 'result';
  toast(`Anotado en ${ids.length} ${ids.length === 1 ? 'planta' : 'plantas'} ✓`);
  render();
}

function createGeneralTasks() {
  const r = gn.result;
  let n = 0;
  if (r) {
    document.querySelectorAll('.gn-task').forEach((c) => {
      if (!c.checked) return;
      const a = r.plantas.find((x) => x.id === c.dataset.id)?.tareas[Number(c.dataset.i)];
      if (!a) return;
      const t = tasksFromActions([a])[0];
      data.plants = data.plants.map((x) => (x.id === c.dataset.id ? { ...x, tasks: [...(x.tasks || []), t] } : x));
      n++;
    });
    if (n) persist();
  }
  gn = null;
  toast(n ? `${n} ${n === 1 ? 'tarea creada' : 'tareas creadas'} 🔔` : 'Listo');
  go('/', true);
}

/* ---------- router ---------- */

function render() {
  const [, name, id] = route().split('/');
  let html;
  if (name === 'p' && getPlant(id)) html = viewDetail(getPlant(id));
  else if (name === 'new') {
    if (!draft || draft.id) draft = newDraft(null);
    html = viewForm();
  } else if (name === 'edit' && getPlant(id)) {
    if (!draft || draft.id !== id) draft = newDraft(getPlant(id));
    html = viewForm();
  } else if (name === 'novedad' && getPlant(id)) {
    if (!nov || nov.plantId !== id) nov = newNov(id);
    html = viewNovedad(getPlant(id));
  } else if (name === 'proyecto' && id === 'nuevo') {
    if (!pj) pj = newPj();
    html = viewPjNew();
  } else if (name === 'proyecto' && getProject(id)) {
    html = viewProject(getProject(id));
  } else if (name === 'novedades') {
    if (!gn) gn = newGn();
    html = viewGeneral();
  } else if (name === 'tareas') html = viewTareas();
  else if (name === 'lugares') html = viewLugares();
  else if (name === 'calendario') html = viewCalendar();
  else if (name === 'ajustes') html = viewSettings();
  else html = viewList();

  const keepScroll = window.scrollY;
  $app.innerHTML = html + soilSheet() + fbSheet();
  if (['', 'new', 'edit', 'ajustes', 'novedad', 'calendario', 'proyecto', 'novedades', 'lugares', 'tareas', 'p'].includes(name || '') && window.__keepScroll) window.scrollTo(0, keepScroll);
  else window.scrollTo(0, 0);
  window.__keepScroll = false;
  if (growOpen && name === 'p') document.getElementById('grow-box')?.scrollIntoView?.({ block: 'center' });
}

window.addEventListener('hashchange', render);

/* ---------- acciones ---------- */

function rerender() {
  window.__keepScroll = true;
  render();
}

async function doAskPerm() {
  perm = await askPermission();
  await reschedule(data.plants, data.settings, extraAlerts());
  if (perm === 'granted') toast('Notificaciones activadas 🔔');
  render();
}

let soilAsk = null; // { id, offset }: esperando que cuentes cómo estaba la tierra

function doWater(id) {
  const before = getPlant(id);
  if (!before) return;
  const offset = daysBetween(nextDue(before), dateStr());
  if (!before.water && offset < 0 && !confirm(`Todavía no toca regar ${before.name}: le toca ${fmtDay(nextDue(before))}.\n\nSi la ves decaída, primero metele el dedo 2 o 3 cm en la tierra: si está húmeda, esperá (más agua la empeora); si está seca, regala un buen riego.\n\n¿Regarla igual hoy?`)) return;
  data.plants = data.plants.map((x) => (x.id === id ? waterPlant(x) : x));
  persist();
  toast(before.water ? `🔄 Anotado. Próximo cambio de agua: ${fmtDay(nextDue(getPlant(id)))}` : `💧 Anotado. Próximo riego: ${fmtDay(nextDue(getPlant(id)))}`);
  soilAsk = before.auto && before.baseDays ? { id, offset } : null;
  render();
}

function answerSoil(v) {
  const ask = soilAsk;
  soilAsk = null;
  const p = ask && getPlant(ask.id);
  if (!p) return render();
  data.plants = data.plants.map((x) => {
    if (x.id !== p.id) return x;
    const tagged = tagLastWatering(x, v);
    return v === 'mal' ? tagged : { ...tagged, ...calibrate(tagged, v, ask.offset) };
  });
  persist();
  if (v === 'mal') {
    toast('Anotado. Sumá una novedad con fotos y te ayudo a ver qué le pasa.');
    nov = newNov(p.id);
    return go(`/novedad/${p.id}`);
  }
  const q = getPlant(p.id);
  toast(v === 'justa' ? 'Perfecto, el ritmo está bien ✓' : `Ajusté el riego: ahora cada ${q.everyDays} días`);
  render();
}

function soilSheet() {
  if (!soilAsk || !getPlant(soilAsk.id)) return '';
  const p = getPlant(soilAsk.id);
  return `<div class="sheet"><div class="sheet-body">
      <div class="sheet-head"><b>${esc(p.name)}: ¿cómo estaba la tierra?</b>
        <button class="icon-btn" data-action="soil-skip" aria-label="Omitir">✕</button></div>
      <div class="sheet-grid">
        <button class="btn secondary" data-action="soil" data-v="humeda">💦 Todavía húmeda</button>
        <button class="btn secondary" data-action="soil" data-v="justa">👌 Justa</button>
        <button class="btn secondary" data-action="soil" data-v="seca">🏜️ Muy seca</button>
        <button class="btn secondary" data-action="soil" data-v="mal">🥀 Se veía mal</button>
      </div>
      <p class="hint" style="margin: 8px 0 0">Con esto aprendo el ritmo real de esta planta en tu casa.</p>
    </div></div>`;
}

async function setPlace(place) {
  data.place = place;
  data.climate = null;
  cityResults = [];
  cityMsg = '';
  persist({ resched: false });
  toast(`📍 ${place.name}`);
  render();
  await refreshClimate(true);
  if (routeName() === 'ajustes') render();
}

function savePlant() {
  syncDraft();
  const d = draft;
  const name = d.name.trim();
  if (!name) return;
  if (d.speciesText.trim() && d.speciesText.trim().toLowerCase() !== d.sci.toLowerCase()) resolveManualSpecies();

  const care = draftCare();
  const pl = placementOf(d.placement);
  const isWater = d.medium === 'agua';
  const auto = !isWater && !!(care && d.auto);
  const baseDays = isWater || !care ? 0 : care.days;
  const everyDays = auto
    ? adjustedDays(baseDays, pl, data.climate?.avgTemp)
    : Math.max(1, Math.min(365, Number(d.everyDays) || 7));

  if (d.sci && (care.source !== 'genérico' || d.candidates.some((c) => c.sci === d.sci))) {
    rememberSpecies(d.sci, d.genus, d.family);
  }
  const speciesLabel = d.sci || d.speciesText.trim();
  if (d.aiCare && d.sci && d.aiCare.sci === d.sci && (!data.species[d.sci] || data.species[d.sci].care?.source !== 'especie')) {
    data.species[d.sci] = { sci: d.sci, names: d.aiCare.names, care: d.aiCare, wiki: data.species[d.sci]?.wiki || '', addedAt: data.species[d.sci]?.addedAt || Date.now(), aiTried: Date.now() };
  }

  if (d.id) {
    data.plants = data.plants.map((x) =>
      x.id === d.id
        ? {
            ...x, name, photo: d.photo, species: speciesLabel, sci: d.sci, genus: d.genus, family: d.family,
            placement: d.placement, auto, baseDays, everyDays, lastWatered: d.lastWatered, water: isWater, zone: d.zone || '',
            tasks: isWater && !(x.tasks || []).some((t) => t.source === 'agua') ? [...(x.tasks || []), cleaningTask()] : x.tasks,
          }
        : x,
    );
    persist();
    syncSpecies();
    toast('Cambios guardados');
    const id = d.id;
    draft = null;
    return go(`/p/${id}`, true);
  }

  const plant = newPlant({
    nid: data.nextNid, name, species: speciesLabel, photo: d.photo, sci: d.sci, genus: d.genus, family: d.family,
    placement: d.placement, auto, baseDays, everyDays, lastWatered: d.lastWatered, water: isWater, zone: d.zone || '',
  });
  if (isWater) plant.tasks = [cleaningTask()];
  data.nextNid += 1;
  data.plants.push(plant);
  persist();
  syncSpecies().then(syncAiCare);
  draft = null;
  toast('Planta agregada 🌿');
  go('/', true);
}

$app.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const { action, id, i } = el.dataset;

  if (action === 'water') {
    e.stopPropagation();
    if (routeName() === '') window.__keepScroll = true;
    return doWater(id);
  }
  if (action === 'open') return go(`/p/${id}`);
  if (action === 'grow-open') {
    growOpen = id;
    return go(`/p/${id}`);
  }
  if (action === 'grow-photo') {
    if (!isNative()) return document.getElementById('g-photo-input')?.click();
    try {
      const ph = await Camera.getPhoto({
        quality: 80, width: 1024, resultType: CameraResultType.DataUrl, source: CameraSource.Prompt,
        promptLabelHeader: 'Foto de la planta', promptLabelPhoto: 'Elegir de la galería',
        promptLabelPicture: 'Sacar foto', promptLabelCancel: 'Cancelar',
      });
      if (ph.dataUrl) {
        growPhoto = await shrink(ph.dataUrl, 640);
        showGrowPhoto();
      }
    } catch {
      /* canceló */
    }
    return;
  }
  if (action === 'grow-save') {
    const p = getPlant(id);
    if (!p) return;
    const raw = document.getElementById('g-cm')?.value.trim().replace(',', '.');
    const cm = raw ? Number(raw) : null;
    if (cm !== null && !(Number.isFinite(cm) && cm >= 0 && cm < 5000)) return toast('Escribí la altura en centímetros (por ejemplo 25).');
    if (cm === null && !growPhoto) return toast('Cargá la altura o una foto.');
    const note = (document.getElementById('g-note')?.value || '').trim().slice(0, 140);
    const entry = { date: dateStr(), cm, note, photo: growPhoto };
    const tr = p.track || { every: TRACK_EVERY, next: dateStr(), on: true };
    data.plants = data.plants.map((x) => (x.id === id ? { ...x, growth: [entry, ...(x.growth || [])].slice(0, 60), track: { ...tr, next: addDays(dateStr(), tr.every || TRACK_EVERY) } } : x));
    growPhoto = '';
    growOpen = '';
    persist();
    toast('📏 Medida guardada');
    return rerender();
  }
  if (action === 'multiply') {
    const p = getPlant(id);
    if (!p) return;
    const kind = el.dataset.kind === 'semilla' ? 'semilla' : 'esqueje';
    const ex = seasonOf(p);
    const ev = ex ? eventsOf(ex).find((e) => (kind === 'semilla' ? e.kind === 'semillas' || e.kind === 'sembrar' : e.kind === 'esquejes')) : null;
    const who = `mi ${p.name}${p.sci ? ` (${p.sci})` : ''}`;
    const known = ev?.steps?.length ? ` Lo que sé de esta especie: ${ev.steps.join(' ')}` : '';
    pj = newPj();
    pj.step = 'form';
    pj.name = kind === 'semilla' ? `Semillas de ${p.name}` : `Esquejes de ${p.name}`;
    pj.description = kind === 'semilla'
      ? `Quiero sacar semillas de ${who} para sembrarlas. Hoy es ${fmtDay(dateStr())}.${known} Decime paso a paso desde hoy cómo y cuándo cosecharlas, cómo guardarlas, cómo sembrarlas y cuándo pasar las plantitas a su lugar; si hoy no es buena época para esta especie, avisame y adaptá el plan.`
      : `Quiero sacar esquejes de ${who} para multiplicarla. Hoy es ${fmtDay(dateStr())}.${known} Decime paso a paso desde hoy dónde cortar, si conviene enraizar en agua o en sustrato, cada cuánto cuidarlos, cuándo pasarlos a tierra y dónde ubicarlos; si hoy no es buena época para esta especie, avisame y adaptá el plan.`;
    return go('/proyecto/nuevo');
  }
  if (action === 'lugares') return go('/lugares');
  if (action === 'tareas') return go('/tareas');
  if (action === 'task-move') {
    const target = el.dataset.to === 'sat' ? nextSaturday(dateStr()) : addDays(dateStr(), 1);
    const mv = (x) => (x.id === id ? { ...x, tasks: (x.tasks || []).map((t) => (t.id === el.dataset.tid ? { ...t, due: target } : t)) } : x);
    data.plants = data.plants.map(mv);
    data.projects = data.projects.map(mv);
    persist();
    toast(`Pasó al ${el.dataset.to === 'sat' ? 'sábado' : 'mañana'} ${fmtDay(target)}`);
    window.__keepScroll = true;
    return render();
  }
  if (action === 'zone-add') {
    data.zones = [...(data.zones || []), ...cleanZones([{ id: `z${Date.now().toString(36)}`, name: 'Nuevo lugar', light: 3, outdoor: false, hot: false, sun: '', note: '' }])];
    persist({ resched: false });
    return rerender();
  }
  if (action === 'zone-del') {
    const z = zoneOf(data.zones, id);
    if (!z || !confirm(`¿Borrar “${z.name}”? Las plantas que estén ahí quedan sin lugar definido.`)) return;
    data.zones = data.zones.filter((x) => x.id !== id);
    data.plants = data.plants.map((p) => (p.zone === id ? { ...p, zone: '' } : p));
    persist({ resched: false });
    return rerender();
  }
  if (action === 'zone-reset') {
    const have = new Set((data.zones || []).map((z) => z.id));
    const back = cleanZones(DEFAULT_ZONES).filter((z) => !have.has(z.id));
    data.zones = [...(data.zones || []), ...back];
    persist({ resched: false });
    toast(back.length ? `Recuperé ${back.length} ${back.length === 1 ? 'lugar' : 'lugares'}` : 'Ya están todos los originales');
    return rerender();
  }
  if (action === 'water-days') {
    const n = Math.max(1, Math.min(60, Number(el.dataset.d) || 7));
    data.plants = data.plants.map((x) => (x.id === id ? { ...x, everyDays: n } : x));
    persist();
    toast(`Ahora te aviso cada ${n} días`);
    return rerender();
  }
  if (action === 'ask-water') {
    const p = getPlant(id);
    if (!p || waterBusy) return;
    if (!online()) return toast('Necesito internet para consultar a Gemini.');
    if (!(await ensureModel())) {
      waterMsg = 'No pude validar la clave de Gemini.';
      return rerender();
    }
    waterBusy = id;
    waterMsg = '';
    rerender();
    const r = await askJson(buildWaterPrompt({ plant: p, sci: p.sci, place: data.place, climate: data.climate }), data.keys.gemini, data.keys.geminiModel);
    waterBusy = '';
    const w = r.error ? null : parseWater(r.text);
    if (w) {
      data.plants = data.plants.map((x) => (x.id === id ? { ...x, waterCare: w } : x));
      persist({ resched: false });
    } else waterMsg = r.error || 'No pude leer la respuesta de Gemini. Probá de nuevo.';
    return rerender();
  }
  if (action === 'gn-open') {
    gn = newGn();
    return go('/novedades');
  }
  if (action === 'gn-back') {
    gn = null;
    return history.length > 1 ? history.back() : go('/', true);
  }
  if (action === 'gn-kind') {
    syncGn();
    const k = el.dataset.k;
    gn.kinds = gn.kinds.includes(k) ? gn.kinds.filter((x) => x !== k) : [...gn.kinds, k];
    return rerender();
  }
  if (action === 'gn-day') {
    syncGn();
    const d = new Date();
    d.setDate(d.getDate() - Number(el.dataset.d));
    gn.date = dateStr(d);
    return rerender();
  }
  if (action === 'gn-all' || action === 'gn-none') {
    syncGn();
    gn.ids = action === 'gn-all' ? data.plants.map((p) => p.id) : [];
    return rerender();
  }
  if (action === 'gn-save') return saveGeneral();
  if (action === 'gn-tasks') return createGeneralTasks();
  if (action === 'open-any') return go(getProject(id) ? `/proyecto/${id}` : `/p/${id}`);
  if (action === 'open-pj') return go(`/proyecto/${id}`);
  if (action === 'pj-new') {
    pj = newPj();
    return go('/proyecto/nuevo');
  }
  if (action === 'pj-back') {
    if (pj && pj.step !== 'pick') {
      syncPj();
      pj.step = pj.step === 'review' ? (pj.fromPaste ? 'paste' : 'form') : pj.step === 'ask' ? 'form' : 'pick';
      pj.msg = '';
      return render();
    }
    pj = null;
    return history.length > 1 ? history.back() : go('/', true);
  }
  if (action === 'pj-ph-add') {
    syncPj();
    return addPjWizardPhoto();
  }
  if (action === 'pj-ph-rm') {
    syncPj();
    pj.photos.splice(Number(i), 1);
    return rerender();
  }
  if (action === 'pj-share') {
    syncPj();
    try {
      const r = await sharePhotosWithText(pjPrompt(true), pj.photos, 'Proyecto de plantas');
      if (r === 'unsupported') toast('Compartir funciona en la app de Android. Usá “Copiar el pedido”.');
      else if (r === 'shared') toast('Si en Gemini no aparece el texto, tocá el cuadro y pegá: ya quedó copiado 📋');
    } catch {
      toast('No pude compartir. Probá con “Copiar el pedido”.');
    }
    return;
  }
  if (action === 'pj-copy-proj') {
    const j = getProject(id);
    if (!j) return;
    pj = newPj();
    pj.step = 'form';
    pj.templateId = j.templateId;
    pj.name = `${j.name} (2)`;
    pj.description = j.description || '';
    pj.rescue = j.icon === '🩺';
    return go('/proyecto/nuevo');
  }
  if (action === 'pj-update') {
    const j = getProject(id);
    if (!j) return;
    pj = newPj();
    pj.updateId = id;
    pj.step = 'form';
    pj.name = j.name;
    pj.rescue = j.icon === '🩺';
    pj.startDate = dateStr();
    return go('/proyecto/nuevo');
  }
  if (action === 'task-time-reset') {
    patchTask(id, el.dataset.tid, { timeCustom: false, time2: null });
    toast('Usa la hora general');
    return rerender();
  }
  if (action === 'pj-pick') {
    const t = templateById(id);
    pj.rescue = id === 'rescate';
    pj.templateId = t ? t.id : null;
    pj.name = t ? (t.id === 'estratificacion' ? 'Perales de semilla' : t.id === 'palta' ? 'Paltas' : t.name) : pj.rescue ? 'Rescate de ' : '';
    pj.step = 'form';
    return render();
  }
  if (action === 'pj-paste-start') {
    pj.fromPaste = true;
    pj.step = 'paste';
    return render();
  }
  if (action === 'pj-manual') {
    syncPj();
    pj.msg = '';
    pj.failed = false;
    pj.step = 'ask';
    return render();
  }
  if (action === 'pj-plan') return pjMakePlan();
  if (action === 'pj-edit') {
    syncPj();
    pj.step = pj.fromPaste ? 'paste' : 'form';
    pj.msg = '';
    return render();
  }
  if (action === 'pj-copy') {
    const ok = await copyText(pjPrompt(true));
    return toast(ok ? 'Pedido copiado. Pegalo en Gemini.' : 'No pude copiar. Abrí "Ver el pedido" y copialo a mano.');
  }
  if (action === 'pj-read') {
    syncPj();
    if (pj.step === 'paste') {
      if (!pj.name.trim()) return ((pj.msg = 'Ponele un nombre al proyecto.'), render());
      if (!pj.startDate) return ((pj.msg = 'Elegí la fecha de inicio.'), render());
    }
    const r = parsePlan(pj.raw, pj.startDate);
    if (!r.ok) {
      pj.msg = r.error;
      return render();
    }
    pj.plan = r.plan;
    pj.msg = '';
    pj.step = 'review';
    return render();
  }
  if (action === 'pj-create') return pjCreate();
  if (action === 'pj-add-photo') return addPjPhoto();
  if (action === 'pj-task-photo') return addTaskPhoto(id, el.dataset.tid);
  if (action === 'pj-rm-photo') {
    syncPjNote();
    pjPhoto = null;
    return rerender();
  }
  if (action === 'pj-log') {
    syncPjNote();
    const text = pjNote.trim();
    if (!text && !pjPhoto) return toast('Escribí algo o sumá una foto.');
    data.projects = data.projects.map((x) => (x.id === id ? addLog(x, { type: 'nota', text, photo: pjPhoto || '' }) : x));
    pjNote = '';
    pjPhoto = null;
    persist({ resched: false });
    toast('Agregado al diario');
    return render();
  }
  if (action === 'pj-finish') {
    data.projects = data.projects.map((x) => (x.id === id ? { ...x, done: !x.done } : x));
    persist();
    return render();
  }
  if (action === 'pj-delete') {
    const j = getProject(id);
    if (j && confirm(`¿Eliminar "${j.name}"? Se borra también su diario.`)) {
      data.projects = data.projects.filter((x) => x.id !== id);
      persist();
      toast('Proyecto eliminado');
      return go('/', true);
    }
    return;
  }
  if (action === 'new') {
    draft = null;
    return go('/new');
  }
  if (action === 'edit') {
    draft = null;
    return go(`/edit/${id}`);
  }
  if (action === 'settings') {
    syncDraft();
    return go('/ajustes');
  }
  if (action === 'back') {
    if (['new', 'edit'].includes(routeName())) draft = null;
    return history.length > 1 ? history.back() : go('/', true);
  }
  if (action === 'ask-perm') return doAskPerm();
  if (action === 'pick-photo') return takePhoto();
  if (action === 'retry-id') return identify();
  if (action === 'not-these') {
    syncDraft();
    draft.candidates = [];
    draft.sci = '';
    draft.genus = '';
    draft.family = '';
    draft.speciesText = '';
    if (!draft.nameTouched) draft.name = '';
    draft.status = 'manual';
    render();
    return document.getElementById('f-species')?.focus();
  }
  if (action === 'pick-cand') {
    syncDraft();
    pickCandidate(Number(i));
    refreshCareZone();
    const sp = document.getElementById('f-species');
    if (sp) sp.value = draft.speciesText;
    return document.querySelectorAll('.cand').forEach((c, k) => c.classList.toggle('on', k === Number(i)));
  }
  if (action === 'placement') {
    syncDraft();
    draft.placement = id;
    return refreshCareZone();
  }
  if (action === 'medium') {
    syncDraft();
    if (draft.medium !== id) {
      draft.medium = id;
      if (id === 'agua') draft.everyDays = waterRenewDays(data.climate?.avgTemp);
      else draft.everyDays = draftCare() ? adjustedDays(draftCare().days, placementOf(draft.placement), data.climate?.avgTemp) : 7;
    }
    return rerender();
  }
  if (action === 'ai-species') {
    syncDraft();
    if (!hasGemini()) return toast('Cargá tu clave de Gemini en Ajustes');
    if (!online()) return toast('Necesito internet para consultar a Gemini');
    const text = draft.speciesText.trim() || (draft.sci ? draft.sci : '') || draft.name.trim();
    const useFoto = !text && !!draft.photo;
    if (!text && !useFoto) return toast('Escribí el nombre de la planta o sacale una foto');
    if (useFoto && !confirm('Voy a enviar la foto a Google (Gemini) para reconocer la planta.\n\nEn el plan gratuito, Google puede usar el contenido para mejorar sus productos y puede ser revisado por personas. No mando tu nombre ni tu ubicación exacta.\n\n¿Enviar?')) return;
    draft.aiBusy = true;
    draft.aiMsg = '';
    rerender();
    let keyErr = null;
    if (!data.keys.geminiModel) {
      let tk = await testGeminiKey(data.keys.gemini);
      if (!tk.ok && (tk.status === 0 || tk.status >= 500)) {
        await new Promise((res) => setTimeout(res, 2500));
        tk = await testGeminiKey(data.keys.gemini);
      }
      if (tk.ok) data.keys.geminiModel = tk.model;
      else keyErr = tk;
    }
    const d0 = draft;
    const r = data.keys.geminiModel
      ? await askSpecies({ text, zones: data.zones || [], zone: zoneOf(data.zones, d0.zone), place: data.place, climate: data.climate, medium: d0.medium }, data.keys.gemini, data.keys.geminiModel, useFoto ? [d0.photo] : [])
      : { error: `No pude validar la clave de Gemini${keyErr ? ` (${keyErr.status ? `error ${keyErr.status}` : 'sin conexión'})` : ''}.` };
    if (draft !== d0) return; // salió de la pantalla
    d0.aiBusy = false;
    if (r.error) {
      if (/ 404/.test(r.error)) data.keys.geminiModel = '';
      d0.aiMsg = r.error;
      return rerender();
    }
    d0.aiCare = r.care;
    d0.aiInfo = r.info;
    d0.sci = r.info.sci;
    d0.genus = r.info.genus;
    d0.family = r.info.family;
    d0.speciesText = r.info.sci;
    d0.candidates = [];
    if (!d0.nameTouched || !d0.name) {
      d0.name = r.info.common || r.info.sci;
      d0.nameTouched = false;
    }
    if (d0.auto) d0.everyDays = adjustedDays(r.care.days, placementOf(d0.placement), data.climate?.avgTemp);
    return rerender();
  }
  if (action === 'ai-zone') {
    syncDraft();
    draft.zone = id || '';
    const z = zoneOf(data.zones, draft.zone);
    if (z) draft.placement = z.placement;
    return rerender();
  }
  if (action === 'zone-pick') {
    syncDraft();
    draft.zone = id || '';
    const z = zoneOf(data.zones, draft.zone);
    if (z) draft.placement = z.placement;
    return rerender();
  }
  if (action === 'test-key') {
    const input = document.getElementById('s-key');
    if (input) {
      data.keys.plantnet = input.value.trim();
      persist({ resched: false });
    }
    if (!data.keys.plantnet) {
      keyMsg = 'Pegá primero tu clave.';
      return rerender();
    }
    if (!online()) {
      keyMsg = 'Necesito internet para probar la clave.';
      return rerender();
    }
    keyMsg = 'Probando…';
    rerender();
    const r = await testKey(data.keys.plantnet);
    keyMsg = r.ok
      ? '✅ PlantNet aceptó la clave.'
      : `PlantNet respondió error ${r.status}${r.msg ? `: ${r.msg}` : ''}.`;
    return rerender();
  }
  if (action === 'backup-save') {
    try {
      const r = await shareTextFile(backupFileName(), JSON.stringify(buildBackup(data), null, 1));
      if (r !== 'cancelled') {
        data.lastBackup = new Date().toISOString();
        persist({ resched: false });
        backupMsg = r === 'downloaded' ? '✅ Respaldo descargado.' : '✅ Respaldo listo. Guardalo en Drive o mandátelo por WhatsApp.';
      }
    } catch {
      backupMsg = 'No pude guardar el respaldo. Probá de nuevo.';
    }
    return rerender();
  }
  if (action === 'cloud-save') {
    const repo = document.getElementById('s-grepo')?.value.trim() || '';
    const token = document.getElementById('s-gtoken')?.value.trim() || '';
    if (!validRepo(repo)) {
      cloudMsg = 'El repositorio va como usuario/nombre.';
      return rerender();
    }
    if (!token) {
      cloudMsg = 'Pegá primero el token de GitHub.';
      return rerender();
    }
    if (!online()) {
      cloudMsg = 'Necesito internet para respaldar.';
      return rerender();
    }
    data.keys.githubRepo = repo;
    data.keys.github = token;
    data.keys.githubAuto = document.getElementById('s-gauto')?.checked !== false;
    persist({ resched: false });
    cloudMsg = '';
    rerender();
    await cloudBackup(true);
    return rerender();
  }
  if (action === 'cloud-restore') {
    const repo = document.getElementById('s-grepo')?.value.trim() || data.keys.githubRepo || '';
    const token = document.getElementById('s-gtoken')?.value.trim() || data.keys.github || '';
    if (!validRepo(repo) || !token) {
      cloudMsg = 'Completá repositorio y token primero.';
      return rerender();
    }
    if (!online()) {
      cloudMsg = 'Necesito internet para restaurar.';
      return rerender();
    }
    data.keys.githubRepo = repo;
    data.keys.github = token;
    persist({ resched: false });
    cloudMsg = 'Buscando el respaldo…';
    rerender();
    const r = await pullBackup({ token, repo });
    if (r.ok) {
      pendingRestore = { backup: r.backup, summary: summarize(r.backup.data) };
      cloudMsg = '';
      backupMsg = '';
    } else {
      cloudMsg = r.error;
    }
    return rerender();
  }
  if (action === 'backup-pick') return document.getElementById('backup-input')?.click();
  if (action === 'restore-cancel') {
    pendingRestore = null;
    backupMsg = '';
    return rerender();
  }
  if (action === 'restore-merge' || action === 'restore-replace') {
    if (!pendingRestore) return;
    const incoming = pendingRestore.backup.data;
    let msg;
    if (action === 'restore-merge') {
      const r = mergeWith(data, incoming);
      data = r.data;
      msg = `✅ Sumé ${r.added} plantas${r.skipped ? ` (${r.skipped} ya estaban)` : ''}.`;
    } else {
      data = replaceWith(data, incoming);
      msg = `✅ Restauré ${incoming.plants.length} plantas.`;
    }
    pendingRestore = null;
    backupMsg = msg;
    persist();
    applyClimate();
    syncOnline();
    return rerender();
  }

  if (action === 'calendar') return go('/calendario');
  if (action === 'ev-done') {
    const label = eventsOf(seasonOf(getPlant(id)) || {}).find((e) => e.kind === el.dataset.kind)?.label || el.dataset.kind;
    data.plants = data.plants.map((x) => (x.id === id ? applyFeedback(x, el.dataset.kind, label, { status: 'hecho', extra: seasonOf(x) }) : x));
    persist();
    toast('Anotado ✓ — no te lo vuelvo a pedir por ahora');
    return render();
  }
  if (action === 'ev-later' || action === 'ev-no') {
    const label = eventsOf(seasonOf(getPlant(id)) || {}).find((e) => e.kind === el.dataset.kind)?.label || el.dataset.kind;
    fb = { id, kind: el.dataset.kind, label, status: action === 'ev-later' ? 'despues' : 'no', reason: '', busy: false, result: null };
    return render();
  }
  if (action === 'fb-send') return submitFb();
  if (action === 'fb-close') {
    fb = null;
    return render();
  }
  if (action === 'rc-yes') {
    const t = (getPlant(id)?.tasks || []).find((k) => k.id === el.dataset.tid);
    data.plants = data.plants.map((x) =>
      x.id === id ? { ...x, tasks: removeTask(x.tasks || [], el.dataset.tid), seasonLog: Object.fromEntries(Object.entries(x.seasonLog || {}).filter(([k]) => k !== t?.recheck)) } : x,
    );
    persist();
    toast('Listo: vuelve a aparecer en los cuidados de esta planta');
    return render();
  }
  if (action === 'rc-no') {
    const p = getPlant(id);
    const t = (p?.tasks || []).find((k) => k.id === el.dataset.tid);
    if (!t) return;
    const label = eventsOf(seasonOf(p) || {}).find((e) => e.kind === t.recheck)?.label || t.recheck;
    data.plants = data.plants.map((x) => (x.id === id ? { ...x, tasks: removeTask(x.tasks || [], t.id) } : x));
    fb = { id, kind: t.recheck, label, status: 'despues', reason: '', busy: false, result: null };
    return render();
  }
  if (action === 'tasks-more') {
    tasksOpen = !tasksOpen;
    window.__keepScroll = true;
    return render();
  }
  if (action === 'tasks-clean') {
    const today = dateStr();
    const isLate = (t) => daysBetween(today, t.due) < 0 && !t.guide;
    const nPl = data.plants.reduce((n, x) => n + (x.tasks || []).filter(isLate).length, 0);
    const nPj = data.projects.reduce((n, x) => n + (x.done ? 0 : (x.tasks || []).filter(isLate).length), 0);
    if (!nPl && !nPj) return toast('No hay tareas vencidas');
    if (!confirm(`¿Limpiar las tareas vencidas?\n\n${nPl ? `• ${nPl} de plantas se descartan.\n` : ''}${nPj ? `• ${nPj} de proyectos pasan a hoy (son pasos de un plan).` : ''}`)) return;
    data.plants = data.plants.map((x) => ((x.tasks || []).some(isLate) ? { ...x, tasks: x.tasks.filter((t) => !isLate(t)) } : x));
    data.projects = data.projects.map((x) => (x.done ? x : { ...x, tasks: (x.tasks || []).map((t) => (isLate(t) ? { ...t, due: today } : t)) }));
    persist();
    toast('Listo, limpio ✓');
    window.__keepScroll = true;
    return render();
  }
  if (action === 'tasks-saturday') {
    const target = nextSaturday(dateStr());
    const total = holders().reduce((n, x) => n + (x.tasks || []).filter((t) => t.due < target).length, 0);
    if (!total) return toast('No había tareas para pasar');
    if (!confirm(`¿Pasar ${total === 1 ? 'la tarea pendiente' : `las ${total} tareas pendientes`} al sábado ${fmtDay(target)}?\n\nDespués podés deshacerlo desde el aviso de la pantalla principal.`)) return;
    const prev = {};
    let moved = 0;
    const mv = (x) => {
      (x.tasks || []).forEach((t) => {
        if (t.due < target) prev[t.id] = t.due;
      });
      const r = postponeTasks(x.tasks || [], target);
      moved += r.moved;
      return r.moved ? { ...x, tasks: r.tasks } : x;
    };
    data.plants = data.plants.map(mv);
    data.projects = data.projects.map((x) => (x.done ? x : mv(x)));
    data.undoMove = { target, prev, at: Date.now() };
    persist();
    toast(`Listo: ${moved === 1 ? '1 tarea pasó' : `${moved} tareas pasaron`} al sábado ${fmtDay(target)}`);
    if (routeName() === 'tareas' || routeName() === '') window.__keepScroll = true;
    return render();
  }
  if (action === 'fold-plants') {
    const cur = plantsOpen === null ? pendingItems(data.plants, data.projects, dateStr()).all.length === 0 : plantsOpen;
    plantsOpen = !cur;
    window.__keepScroll = true;
    return render();
  }
  if (action === 'rain') {
    const t = data.plants.filter(isOutPlant);
    if (!t.length) return toast('No tenés plantas de afuera sin techo');
    const names = t.map((p) => p.name).join(', ');
    const cov = data.plants.filter(isCoveredPlant).map((p) => p.name);
    if (!confirm(`🌧️ ¿Llovió bien, como para mojar la tierra a fondo?\n\nCuento como regadas hoy a las plantas de afuera (${t.length}): ${names}.\nSu próximo riego se cuenta desde hoy.${cov.length ? `\n\nNo cuento las que están bajo techo (${cov.join(', ')}): si llovió con viento y se mojaron, regalas a mano.` : ''}\n\nUna llovizna que apenas mojó la superficie no alcanza: en ese caso cancelá.`)) return;
    const prev = {};
    const ids = new Set(t.map((p) => p.id));
    data.plants = data.plants.map((x) => {
      if (!ids.has(x.id)) return x;
      prev[x.id] = x.lastWatered;
      return waterPlant(x, new Date(), '🌧️ Lluvia');
    });
    data.undoRain = { prev, at: Date.now() };
    persist();
    toast(`🌧️ Anotado: ${t.length} ${t.length === 1 ? 'planta regada' : 'plantas regadas'} por la lluvia`);
    return render();
  }
  if (action === 'undo-rain') {
    const u = data.undoRain;
    if (!u) return;
    data.plants = data.plants.map((x) => {
      if (!(x.id in u.prev)) return x;
      const h = x.history[0];
      return { ...x, lastWatered: u.prev[x.id], history: h && h.type === 'riego' && h.note === '🌧️ Lluvia' ? x.history.slice(1) : x.history };
    });
    data.undoRain = null;
    persist();
    toast('Deshecho: el riego volvió a su fecha');
    return render();
  }
  if (action === 'rain-dismiss') {
    data.undoRain = null;
    persist({ resched: false });
    return render();
  }
  if (action === 'undo-saturday') {
    const u = data.undoMove;
    if (!u) return;
    const back = (x) => ((x.tasks || []).some((t) => u.prev[t.id] && t.due === u.target) ? { ...x, tasks: x.tasks.map((t) => (u.prev[t.id] && t.due === u.target ? { ...t, due: u.prev[t.id] } : t)) } : x);
    data.plants = data.plants.map(back);
    data.projects = data.projects.map(back);
    data.undoMove = null;
    persist();
    toast('Deshecho: las tareas volvieron a su fecha');
    return render();
  }
  if (action === 'undo-dismiss') {
    data.undoMove = null;
    persist({ resched: false });
    return render();
  }
  if (action === 'task-later') {
    data.plants = data.plants.map((x) => (x.id === id ? retryStep(x, el.dataset.tid) : x));
    persist();
    toast('Te vuelvo a preguntar más adelante');
    return render();
  }
  if (action === 'guide-start') return startGuideFlow(id, el.dataset.kind);
  if (action === 'guide-cancel') {
    data.plants = data.plants.map((x) => (x.id === id ? cancelGuide(x) : x));
    persist();
    return render();
  }
  if (action === 'guide-project') {
    const p = getPlant(id);
    pj = newPj();
    pj.step = 'form';
    pj.name = `Semillas de ${p.name}`;
    pj.description = `Germinar las semillas de ${p.name}${p.sci ? ` (${p.sci})` : ''} que acabo de cosechar y secar.`;
    data.plants = data.plants.map((x) => (x.id === id ? cancelGuide(x) : x));
    persist();
    return go('/proyecto/nuevo');
  }
  if (action === 'abono-task') {
    const p = getPlant(id);
    const ex = p && seasonOf(p);
    if (!ex?.abono?.cadaDias) return;
    const { meses, cadaDias, conLoQueTengo, detalle } = ex.abono;
    let due = addDays(dateStr(), cadaDias);
    for (let k = 0; !meses.includes(Number(due.slice(5, 7))) && k < 400; k++) due = addDays(due, 1);
    const t = makeTask({
      title: `Abonar ${p.name}`, detail: conLoQueTengo || detalle || '', due, time: `${pad(data.settings.hour)}:${pad(data.settings.minute)}`,
      every: cadaDias, months: meses, source: 'abono',
    });
    data.plants = data.plants.map((x) => (x.id === id ? { ...x, tasks: [...(x.tasks || []), t] } : x));
    persist();
    toast(`Listo: primer aviso el ${fmtDay(due)}`);
    return render();
  }
  if (action === 'soil') return answerSoil(el.dataset.v);
  if (action === 'soil-skip') {
    soilAsk = null;
    return render();
  }
  if (action === 'calib-reset') {
    data.plants = data.plants.map((x) => (x.id === id ? { ...x, calib: 1, calibN: 0 } : x));
    persist();
    toast('Volví al ritmo original');
    return render();
  }
  if (action === 'nov-start') {
    nov = newNov(id);
    return go(`/novedad/${id}`);
  }
  if (nov && routeName() === 'novedad') {
    if (action === 'nov-add-photo') return addNovPhoto();
    if (action === 'nov-rm-photo') {
      syncNov();
      nov.photos.splice(Number(i), 1);
      return rerender();
    }
    if (action === 'nov-build') {
      nov.mode = 'normal';
      syncNov();
      if (!nov.text.trim() && !nov.photos.length) {
        nov.msg = 'Escribí qué notaste o agregá al menos una foto.';
        return rerender();
      }
      nov.msg = '';
      nov.step = 'ask';
      return render();
    }
    if (action === 'nov-edit') {
      syncNov();
      nov.mode = 'normal';
      nov.step = 'form';
      nov.msg = '';
      return render();
    }
    if (action === 'nov-copy') {
      const ok = await copyText(novPrompt(getPlant(nov.plantId)));
      return toast(ok ? 'Pedido copiado. Pegalo en Gemini 📋' : 'No pude copiarlo. Abrí “Ver el pedido” y copialo a mano.');
    }
    if (action === 'nov-share') {
      syncNov();
      try {
        const r = await sharePhotosWithText(novPrompt(getPlant(nov.plantId)), nov.photos);
        if (r === 'unsupported') return toast('Compartir funciona en la app de Android. Usá “Copiar el pedido”.');
        if (r === 'shared') toast('Si en Gemini no aparece el texto, tocá el cuadro y pegá: ya quedó copiado 📋');
      } catch {
        toast('No pude compartir. Probá con “Copiar el pedido”.');
      }
      return;
    }
    if (action === 'nov-paste') {
      syncNov();
      nov.step = 'paste';
      nov.raw = '';
      nov.msg = '';
      return render();
    }
    if (action === 'nov-convert') {
      syncNov();
      const text = nov.raw;
      if (!text.trim()) {
        nov.msg = 'Pegá primero el texto de Gemini.';
        return render();
      }
      const direct = parseAnswer(text);
      if (direct.ok) {
        nov.result = direct.result;
        nov.text = nov.text || 'Plan recibido de Gemini';
        nov.step = 'review';
        nov.msg = '';
        return render();
      }
      nov.pasted = text;
      nov.text = nov.text || 'Plan recibido de Gemini';
      if (hasGemini() && online() && (await ensureModel())) {
        nov.busy = true;
        render();
        const r = await askJson(buildConvertPrompt({ plant: getPlant(nov.plantId), text }), data.keys.gemini, data.keys.geminiModel);
        nov.busy = false;
        const pr = r.text ? parseAnswer(r.text) : null;
        if (pr?.ok) {
          nov.result = pr.result;
          nov.step = 'review';
          nov.msg = '';
          return render();
        }
        nov.msg = r.error || (pr && pr.error) || 'No pude convertirlo. Probá de nuevo.';
        if (/ 404/.test(r.error || '')) data.keys.geminiModel = '';
        return render();
      }
      nov.mode = 'convert';
      nov.raw = '';
      nov.step = 'ask';
      nov.msg = '';
      return render();
    }
    if (action === 'nov-read') {
      syncNov();
      const r = parseAnswer(nov.raw);
      if (!r.ok) {
        nov.msg = r.error;
        return rerender();
      }
      nov.msg = '';
      nov.result = r.result;
      nov.step = 'review';
      return render();
    }
    if (action === 'nov-back-ask') {
      nov.step = 'ask';
      nov.msg = '';
      return render();
    }
    if (action === 'nov-save') return saveNov(true);
    if (action === 'nov-save-only') return saveNov(false);
  }
  if (action === 'task-done' || action === 'task-del') {
    const { tid } = el.dataset;
    // en un proyecto, hacer una tarea con atraso corre las que siguen (con confirmación) para mantener los tiempos entre pasos
    let shifted = 0;
    if (action === 'task-done') {
      const pj0 = getProject(id);
      const t0 = pj0?.tasks?.find((k) => k.id === tid);
      if (t0 && !t0.guide) {
        const r = shiftFollowing(pj0.tasks, tid);
        const dd = `${r.days} ${r.days === 1 ? 'día' : 'días'}`;
        if (r.days && r.moved && confirm(`Hiciste esta tarea ${dd} tarde.\n\n¿Corro ${r.moved === 1 ? 'la tarea que sigue' : `las ${r.moved} tareas que siguen`} del proyecto ${dd}, para mantener el tiempo entre los pasos?`)) shifted = r.days;
      }
    }
    const upd = (x) => {
      if (x.id !== id) return x;
      const task = (x.tasks || []).find((k) => k.id === tid);
      if (action === 'task-done' && task?.guide) return advanceGuide(x, tid, `${pad(data.settings.hour)}:${pad(data.settings.minute)}`);
      const base = shifted ? shiftFollowing(x.tasks || [], tid).tasks : x.tasks || [];
      const next = { ...x, tasks: action === 'task-done' ? completeTask(base, tid) : removeTask(x.tasks || [], tid) };
      return getProject(id) && action === 'task-done' && task ? addLog(next, { type: 'tarea', text: `✓ ${task.title}` }) : next;
    };
    data.plants = data.plants.map(upd);
    data.projects = data.projects.map(upd);
    persist();
    toast(action === 'task-done' ? (shifted ? `Tarea hecha ✓ · el resto del plan se corrió ${shifted} ${shifted === 1 ? 'día' : 'días'}` : 'Tarea hecha ✓') : 'Tarea borrada');
    if (routeName() === 'tareas' || routeName() === '') window.__keepScroll = true;
    return render();
  }
  if (action === 'test-gkey') {
    const input = document.getElementById('s-gkey');
    if (input) {
      data.keys.gemini = input.value.trim();
      data.keys.geminiModel = '';
      persist({ resched: false });
    }
    if (!data.keys.gemini) {
      gMsg = 'Pegá primero tu clave.';
      return rerender();
    }
    if (!online()) {
      gMsg = 'Necesito internet para probar la clave.';
      return rerender();
    }
    gMsg = 'Probando…';
    rerender();
    const r = await testGeminiKey(data.keys.gemini);
    if (r.ok) {
      data.keys.geminiModel = r.model;
      persist({ resched: false });
      gMsg = `✅ Clave aceptada (modelo ${r.model}). Voy a consultar las especies que lo necesiten.`;
      rerender();
      syncAiCare();
      return;
    }
    gMsg = `Google respondió error ${r.status}${r.msg ? `: ${r.msg}` : ''}.`;
    return rerender();
  }
  if (action === 'exact-alarm') {
    await openExactAlarmSettings();
    return toast('Activá “Permitir alarmas y recordatorios” y volvé a la app.');
  }
  if (action === 'sync-now') {
    toast('Completando…');
    await syncSpecies();
    return render();
  }

  if (action === 'add-note') {
    const input = document.getElementById('note');
    const text = input.value.trim();
    if (!text) return;
    data.plants = data.plants.map((x) => (x.id === id ? addNote(x, text) : x));
    persist({ resched: false });
    return render();
  }

  if (action === 'delete') {
    const p = getPlant(id);
    if (p && confirm(`¿Eliminar "${p.name}"? Se borra también su historial.`)) {
      data.plants = data.plants.filter((x) => x.id !== id);
      persist();
      draft = null;
      toast('Planta eliminada');
      return go('/', true);
    }
  }

  if (action === 'test-notif') {
    const ok = await sendTest();
    return toast(ok ? 'Te llega en 5 segundos. Podés salir de la app.' : 'No se pudo programar la prueba.');
  }

  if (action === 'use-gps') {
    cityMsg = 'Buscando tu ubicación…';
    rerender();
    try {
      const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 15000 });
      const { latitude: lat, longitude: lon } = pos.coords;
      return setPlace({ name: `Mi ubicación (${lat.toFixed(2)}, ${lon.toFixed(2)})`, lat, lon });
    } catch {
      cityMsg = 'No pude obtener la ubicación. Revisá el permiso o buscá tu ciudad.';
      return rerender();
    }
  }

  if (action === 'search-city') {
    const q = document.getElementById('city-q').value.trim();
    if (q.length < 2) return;
    if (!online()) {
      cityMsg = 'Necesito internet para buscar la ciudad.';
      return rerender();
    }
    cityMsg = 'Buscando…';
    cityResults = [];
    rerender();
    try {
      cityResults = await searchCity(q);
      cityMsg = cityResults.length ? '' : 'No encontré esa ciudad.';
    } catch {
      cityMsg = 'No pude buscar. Probá de nuevo.';
    }
    return rerender();
  }

  if (action === 'pick-city') return setPlace(cityResults[Number(i)]);
});

/** Asigna el lugar de la casa a una planta (y el tipo de lugar que usa el riego). */
function setZone(plantId, zoneId) {
  const z = zoneOf(data.zones, zoneId);
  data.plants = data.plants.map((x) => (x.id === plantId ? { ...x, zone: z ? z.id : '', ...(z ? { placement: z.placement } : {}) } : x));
  applyClimate();
  persist();
  toast(z ? `Lugar: ${z.name}` : 'Lugar sin definir');
  rerender();
}

/** Edita un dato de un lugar; las plantas que están ahí toman el nuevo tipo de lugar. */
function patchZone(zid, field, value) {
  data.zones = data.zones.map((z) => (z.id === zid ? cleanZones([{ ...z, [field]: value, placement: undefined }])[0] : z));
  const nz = zoneOf(data.zones, zid);
  if (nz) data.plants = data.plants.map((p) => (p.zone === zid ? { ...p, placement: nz.placement } : p));
  applyClimate();
  persist();
  rerender();
}

$app.addEventListener('change', async (e) => {
  const t = e.target;
  if (t.dataset?.zoneSel !== undefined && t.tagName === 'SELECT') return setZone(t.dataset.zoneSel, t.value);
  if (t.dataset?.zid && t.dataset?.zf) return patchZone(t.dataset.zid, t.dataset.zf, t.type === 'checkbox' ? t.checked : t.value);
  if (t.id === 'photo-input' && t.files[0]) {
    try {
      await onPhoto(await fileToDataURL(t.files[0]));
    } catch (err) {
      toast(err.message);
    }
  }
  if (t.id === 'backup-input' && t.files[0]) {
    const file = t.files[0];
    t.value = '';
    try {
      const r = parseBackup(await file.text());
      if (r.ok) {
        pendingRestore = { backup: r.backup, summary: summarize(r.backup.data) };
        backupMsg = '';
      } else {
        pendingRestore = null;
        backupMsg = r.error;
      }
    } catch {
      backupMsg = 'No pude leer el archivo.';
    }
    return rerender();
  }
  if (t.classList?.contains('t-time') && t.value) {
    patchTask(t.dataset.id, t.dataset.tid, { time: t.value, timeCustom: true });
    toast(`Esta tarea avisa a las ${t.value}`);
    rerender();
  }
  if (t.classList?.contains('t-time2')) {
    patchTask(t.dataset.id, t.dataset.tid, { time2: t.value || null });
    toast(t.value ? `También avisa a las ${t.value}` : 'Sin segunda hora');
    rerender();
  }
  if (t.id === 'pj-photos-input' && t.files[0] && pj) {
    try {
      syncPj();
      pj.photos.push(await shrink(await fileToDataURL(t.files[0]), 900));
      rerender();
    } catch (err) {
      toast(err.message);
    }
  }
  if (t.id === 'pj-task-photo-input' && t.files[0] && taskPhotoTarget) {
    try {
      const { id, tid } = taskPhotoTarget;
      await saveTaskPhoto(id, tid, await shrink(await fileToDataURL(t.files[0]), 900));
      t.value = '';
    } catch (err) {
      toast(err.message);
    }
  }
  if (t.id === 'pj-photo-input' && t.files[0]) {
    try {
      syncPjNote();
      pjPhoto = await shrink(await fileToDataURL(t.files[0]), 640);
      rerender();
    } catch (err) {
      toast(err.message);
    }
  }
  if (t.id === 'nov-photo-input' && t.files[0] && nov) {
    try {
      syncNov();
      nov.photos.push(await shrink(await fileToDataURL(t.files[0]), 900));
      rerender();
    } catch (err) {
      toast(err.message);
    }
  }
  if (t.id === 'f-species') {
    syncDraft();
    resolveManualSpecies();
    refreshCareZone();
    document.querySelectorAll('.cand').forEach((c, k) => c.classList.toggle('on', draft.candidates[k]?.sci === draft.sci));
  }
  if (t.id === 'f-auto') {
    syncDraft();
    refreshCareZone();
  }
  if (t.id === 's-time' && t.value) {
    const [h, m] = t.value.split(':').map(Number);
    data.settings = { ...data.settings, hour: h, minute: m };
    persist();
    toast(`Aviso a las ${pad(h)}:${pad(m)}`);
  }
  if (t.id === 's-notif') {
    data.settings = { ...data.settings, notifMode: t.value === 'separados' ? 'separados' : 'resumen' };
    persist();
    toast(t.value === 'separados' ? 'Un aviso por cada cosa' : 'Un solo aviso por la mañana');
  }
  if (t.id === 'g-every') {
    const pl = getPlant(t.dataset.id);
    if (pl) {
      const v = Number(t.value);
      const tr = pl.track || { every: TRACK_EVERY, next: dateStr(), on: true };
      data.plants = data.plants.map((x) => (x.id === pl.id ? { ...x, track: v ? { ...tr, on: true, every: v, next: addDays(x.growth?.[0]?.date || dateStr(), v) } : { ...tr, on: false } } : x));
      persist();
      toast(v ? `Te pido medidas cada ${v} días` : 'No te pido más medidas de esta planta');
      rerender();
    }
  }
  if (t.id === 'g-photo-input' && t.files[0]) {
    try {
      growPhoto = await shrink(await fileToDataURL(t.files[0]), 640);
      t.value = '';
      showGrowPhoto();
    } catch (err) {
      toast(err.message);
    }
  }
  if (t.id === 's-gkey') {
    data.keys.gemini = t.value.trim();
    data.keys.geminiModel = '';
    persist({ resched: false });
    toast(data.keys.gemini ? 'Clave guardada' : 'Clave borrada');
    if (data.keys.gemini) syncAiCare();
  }
  if (t.id === 's-grepo' || t.id === 's-gtoken' || t.id === 's-gauto') {
    if (t.id === 's-gauto') data.keys.githubAuto = t.checked;
    persist({ resched: false });
  }
  if (t.id === 's-key') {
    data.keys.plantnet = t.value.trim();
    persist({ resched: false });
    toast(data.keys.plantnet ? 'Clave guardada' : 'Clave borrada');
  }
});

$app.addEventListener('submit', (e) => {
  if (e.target.id !== 'form') return;
  e.preventDefault();
  savePlant();
});

window.addEventListener('online', () => syncOnline());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  exactAlarmState().then((v) => {
    if (v !== exactAlarm) {
      exactAlarm = v;
      if (routeName() === 'ajustes') render();
    }
  });
  syncOnline();
  maybeAutoBackup();
});

/* ---------- arranque ---------- */

setSaveErrorHandler(() => toast('⚠️ No pude guardar los cambios. Probá liberar espacio en el celular.'));
window.addEventListener('pagehide', () => flushNow());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushNow();
});

(async function init() {
  data = await loadAsync();
  const uz = upgradeZones(data.zones);
  if (uz.changed) data.zones = uz.zones;
  let tidy = false;
  const ei = endInfiniteTasks(data.plants);
  const ar = archiveStale(ei.plants);
  if (ei.n || ar.n) {
    data.plants = ar.plants;
    tidy = true;
    if (ar.n) setTimeout(() => toast(`Archivé ${ar.n === 1 ? '1 tarea vieja' : `${ar.n} tareas viejas`} (vencidas hace más de ${STALE_DAYS} días)`), 800);
  }
  if (upgradeSpeciesFromTable() || uz.changed || tidy) persist({ resched: false });
  // Rescate único: pasaron todo al sábado sin querer (14/11/2026) antes de existir "Deshacer"
  if (!data.undoMove && !data.undoLegacy && dateStr() === '2026-11-14') {
    const target = '2026-11-21';
    const prev = {};
    const isPlan = (t) => /patio|pleno sol|sol pleno/i.test(`${t.title} ${t.detail}`);
    [...data.plants, ...data.projects].forEach((x) => (x.tasks || []).forEach((t) => {
      if (t.due === target && !isPlan(t) && !t.every) prev[t.id] = '2026-11-14';
    }));
    data.undoLegacy = true;
    if (Object.keys(prev).length >= 3) data.undoMove = { target, prev, at: Date.now() };
  }
  try {
    navigator.storage?.persist?.(); // pide que Android no borre los datos si falta espacio
  } catch {
    /* no pasa nada */
  }
  try {
    // versión en línea (GitHub Pages): copia sin conexión; la app empaquetada no lo necesita
    if ('serviceWorker' in navigator && location.hostname.endsWith('github.io')) navigator.serviceWorker.register('./sw.js').catch(() => {});
  } catch {
    /* no pasa nada */
  }
  await setupChannel();
  perm = await permissionState();
  exactAlarm = await exactAlarmState();
  onNotificationTap((plantId) => {
    if (getPlant(plantId)) go(`/p/${plantId}`);
    else if (getProject(plantId)) go(`/proyecto/${plantId}`);
    else go('/'); // el resumen de la mañana abre el inicio
  });
  const r = refreshCare(data, lookup);
  data.plants = r.plants;
  applyClimate();
  persist();
  await reschedule(data.plants, data.settings, extraAlerts());
  render();
  syncOnline();
  maybeAutoBackup();
})();
