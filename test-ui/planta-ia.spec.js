import { test, expect, vi } from 'vitest';

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('planta nueva: escribo el nombre científico y Gemini dice qué necesita y dónde ponerla', async () => {
  window.scrollTo = () => {};
  const prompts = [];
  globalThis.fetch = vi.fn(async (url, opts) => {
    const u = String(url);
    if (u.includes('/models?')) return new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] }));
    if (u.includes(':generateContent')) {
      prompts.push(opts?.body || '');
      if (String(opts?.body).includes('Rarus novus')) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({
          nombre_cientifico: 'Rarus novus', nombre_comun: 'Rara nueva', familia: 'Araceae', riego_dias: 6, luz: 2, temp_minima_c: 10, temp_maxima_c: 32, humedad: 'alta', apta_exterior: false,
          consejos: ['Sin sol directo'],
          lugares: [{ id: 'baja', encaja: 'bien', motivo: 'Luz filtrada ideal.' }, { id: 'patio-sol', encaja: 'mal', motivo: 'Demasiado sol.' }],
          mejor_lugar_id: 'baja', resumen_lugar: 'Ponela adentro, en planta baja.', seguridad: 'alta',
        }) }] } }] }));
      }
    }
    return new Response('{}', { status: 404 });
  });
  localStorage.setItem('plantas.v1', JSON.stringify({ plants: [], nextNid: 1, keys: { plantnet: '', gemini: 'GK', geminiModel: '' } }));
  document.body.innerHTML = '<div id="app"></div><div id="toast"></div>';
  await import('../src/main.js');
  await wait(100);
  location.hash = '#/new'; await wait();
  const app = document.getElementById('app');
  expect(app.textContent).toContain('Nombre científico o común');
  const sp = document.getElementById('f-species');
  sp.value = 'Rarus novus';
  document.querySelector('[data-action="ai-species"]').click();
  await wait(300);
  const body = prompts[prompts.length - 1];
  expect(body).toContain('Rarus novus');
  expect(body).toContain('Adentro · planta baja'); // lugares de la casa
  expect(app.textContent).toContain('Rara nueva');
  expect(app.textContent).toContain('Ponela adentro, en planta baja.');
  expect(document.getElementById('f-name').value).toBe('Rara nueva');
  // aplicar el lugar sugerido y guardar
  document.querySelector('[data-action="ai-zone"]').click(); await wait();
  document.getElementById('form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })); await wait(200);
  const s = JSON.parse(localStorage.getItem('plantas.v1'));
  expect(s.plants[0].zone).toBe('baja');
  expect(s.plants[0].sci).toBe('Rarus novus');
  expect(s.species['Rarus novus'].care.source).toBe('IA');
  expect(s.species['Rarus novus'].care.days).toBe(6);
});
