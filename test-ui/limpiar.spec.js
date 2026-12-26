import { test, expect } from 'vitest';

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };

test('tareas: las viejas se archivan solas, se ve un máximo de 5 y "Limpiar" descarta las vencidas', async () => {
  window.scrollTo = () => {};
  const T = (id, due, extra = {}) => ({ id, title: `Tarea ${id}`, detail: '', due, time: '09:00', every: null, left: null, source: 'novedad', ...extra });
  const tasks = [T('v1', d(-10)), T('a1', d(0)), T('a2', d(-1)), T('a3', d(-1)), T('a4', d(-2)), T('a5', d(-2)), T('a6', d(-3)), T('inf', d(0), { every: 3, left: null })];
  const P = { id: 'a', nid: 1, name: 'Lavanda', species: '', location: '', photo: '', sci: '', genus: '', family: '', placement: 'balcon', auto: false, baseDays: 0, water: false, zone: '', everyDays: 7, lastWatered: d(0), createdAt: new Date().toISOString(), history: [], tasks };
  localStorage.setItem('plantas.v1', JSON.stringify({ plants: [P], nextNid: 2, projects: [], zones: [], keys: {} }));
  document.body.innerHTML = '<div id="app"></div><div id="toast"></div>';
  await import('../src/main.js');
  await wait(100);
  const app = document.getElementById('app');
  let st = JSON.parse(localStorage.getItem('plantas.v1'));
  expect(st.plants[0].tasks.find((t) => t.id === 'v1')).toBeUndefined(); // vencida hace 10 días: archivada
  expect(st.plants[0].tasks.find((t) => t.id === 'inf').every).toBe(null); // ya no se repite
  expect(app.querySelectorAll('.hoy-row .what').length).toBe(5);
  expect(app.textContent).toContain('Ver 2 más');
  app.querySelector('[data-action="tasks-more"]').click(); await wait();
  expect(app.querySelectorAll('.hoy-row .what').length).toBe(7);

  window.confirm = () => true;
  document.querySelector('[data-action="tasks-clean"]').click(); await wait(100);
  st = JSON.parse(localStorage.getItem('plantas.v1'));
  expect(st.plants[0].tasks.map((t) => t.id).sort()).toEqual(['a1', 'inf']);
});
