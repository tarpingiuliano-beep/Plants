import { test, expect } from 'vitest';

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };

test('cuaderno: riego fuera de plan pide confirmación y el botón Llovió riega las de afuera (con deshacer)', async () => {
  window.scrollTo = () => {};
  const P = (id, name, placement, last) => ({ id, nid: 1, name, species: '', location: '', photo: '', sci: '', genus: '', family: '', placement, auto: false, baseDays: 0, water: false, zone: '', everyDays: 7, lastWatered: last, createdAt: new Date().toISOString(), history: [], tasks: [] });
  localStorage.setItem('plantas.v1', JSON.stringify({
    plants: [P('a', 'Lavanda', 'balcon', d(-3)), P('b', 'Ficus', 'interior-luz', d(-3)), { ...P('c', 'Violeta', 'balcon', d(-3)), zone: 'borde' }], nextNid: 3, projects: [], zones: [{ id: 'borde', name: 'Borde', light: 3, outdoor: true, covered: true, hot: false, placement: 'balcon', sun: '', note: '' }], keys: {},
  }));
  document.body.innerHTML = '<div id="app"></div><div id="toast"></div>';
  await import('../src/main.js');
  await wait(100);
  const app = document.getElementById('app');
  expect(app.textContent).toContain('Cuaderno de hoy');
  expect(app.textContent).toContain('Mis plantas (3)');

  // riego fuera de plan: si cancelo, no se anota
  let asked = '';
  window.confirm = (m) => ((asked = m), false);
  document.querySelector('.plant-card [data-action="water"][data-id="a"]').click(); await wait();
  expect(asked).toContain('Todavía no toca regar Lavanda');
  expect(JSON.parse(localStorage.getItem('plantas.v1')).plants[0].lastWatered).toBe(d(-3));

  // Llovió: solo la de afuera
  window.confirm = (m) => ((asked = m), true);
  document.querySelector('[data-action="rain"]').click(); await wait(100);
  expect(asked).toContain('Lavanda');
  expect(asked).not.toContain('Ficus');
  expect(asked).toContain('No cuento las que están bajo techo (Violeta)');
  let st = JSON.parse(localStorage.getItem('plantas.v1'));
  expect(st.plants.find((p) => p.id === 'a').lastWatered).toBe(d(0));
  expect(st.plants.find((p) => p.id === 'b').lastWatered).toBe(d(-3));
  expect(st.plants.find((p) => p.id === 'c').lastWatered).toBe(d(-3));
  expect(app.textContent).toContain('Marcaste lluvia');

  // deshacer
  document.querySelector('[data-action="undo-rain"]').click(); await wait(100);
  st = JSON.parse(localStorage.getItem('plantas.v1'));
  expect(st.plants.find((p) => p.id === 'a').lastWatered).toBe(d(-3));
  expect(st.plants.find((p) => p.id === 'a').history.length).toBe(0);
});
