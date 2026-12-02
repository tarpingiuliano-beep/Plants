import { test, expect } from 'vitest';

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const d = (n) => { const x = new Date(); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };

test('foto de una tarea: ofrece revisar el plan con Gemini (sin clave arma el pedido)', async () => {
  window.scrollTo = () => {};
  globalThis.Image = class { set src(v) { setTimeout(() => this.onerror && this.onerror(), 0); } };
  const T = (id, due) => ({ id, title: `Tarea ${id}`, detail: '', due, time: '09:00', every: null, left: null, source: 'proyecto' });
  localStorage.setItem('plantas.v1', JSON.stringify({
    plants: [], nextNid: 1, settings: { hour: 9, minute: 0 },
    projects: [{ id: 'j1', name: 'Esquejes', icon: '✂️', startDate: d(-5), done: false, plan: { resumen: '', diagnostico: '', materiales: [], consejos: [], alertas: [], etapas: [{ dia: 0, titulo: 'x', detalle: '', cada: null, veces: null }], source: 'Gemini', confidence: 'media' }, log: [], description: '', tasks: [T('A', d(0)), T('B', d(3))] }],
  }));
  document.body.innerHTML = '<div id="app"></div><div id="toast"></div>';
  await import('../src/main.js');
  await wait(60);
  location.hash = '#/proyecto/j1'; await wait();

  // rechaza: solo queda en el diario
  let asked = '';
  window.confirm = (m) => ((asked = m), false);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const inp = document.getElementById('pj-task-photo-input');
  expect(inp).toBeTruthy();
  document.querySelector('[data-action="pj-task-photo"][data-tid="A"]').click(); await wait();
  const file = new File([Uint8Array.from(atob(png.split(',')[1]), (c) => c.charCodeAt(0))], 'a.png', { type: 'image/png' });
  Object.defineProperty(inp, 'files', { value: [file], configurable: true });
  inp.dispatchEvent(new Event('change', { bubbles: true })); await wait(300);
  expect(asked).toContain('Gemini');
  const st = JSON.parse(localStorage.getItem('plantas.v1'));
  expect(st.projects[0].log.some((l) => l.photo)).toBe(true);

  // acepta (sin clave): abre el formulario de actualizar plan con la foto y el contexto de la tarea
  window.confirm = () => true;
  document.querySelector('[data-action="pj-task-photo"][data-tid="B"]').click(); await wait();
  const inp2 = document.getElementById('pj-task-photo-input');
  Object.defineProperty(inp2, 'files', { value: [file], configurable: true });
  inp2.dispatchEvent(new Event('change', { bubbles: true })); await wait(300);
  expect(location.hash).toContain('/proyecto/nuevo');
  expect(document.getElementById('app').textContent).toContain('Tarea B');
});
